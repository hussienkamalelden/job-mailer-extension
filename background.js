// Background worker: runs the send queue, so it keeps going even if the side panel is closed.

import { loadFiles } from "./db.js";
import { getSettings, isValidEmail } from "./shared.js";

const GMAIL = "https://mail.google.com/";
const CLOSE_AFTER_MS = 35_000; // longer than Gmail's max "Undo send" (30 s)
const MAX_OPEN_TABS = 5;       // manual mode: emails waiting for you at the same time

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Run state. All changes go through one queue so parallel events never overwrite each other.
let queue = Promise.resolve();
function update(fn) {
  queue = queue
    .then(async () => {
      const { run } = await chrome.storage.local.get("run");
      if (!run) return;
      fn(run);
      await chrome.storage.local.set({ run });
    })
    .catch((e) => console.warn("run update failed", e));
  return queue;
}
function replaceRun(run) {
  queue = queue.then(() => chrome.storage.local.set({ run })).catch(() => {});
  return queue;
}
async function readRun() {
  await queue;
  const { run } = await chrome.storage.local.get("run");
  return run || null;
}

let running = false;
let stopFlag = false;

// A fresh worker that finds an "active" run means the old worker was stopped mid-run.
update((run) => {
  if (!run.active) return;
  run.active = false;
  run.countdown = null;
  for (const it of run.items) {
    if (it.status === "working") {
      it.status = "error";
      it.detail = "Interrupted. It may or may not have been sent: check your Sent folder.";
    } else if (it.status === "queued") {
      it.status = "skipped";
      it.detail = "Interrupted before sending";
    }
  }
});

// Tabs opened by this extension (cleared when the browser restarts).
async function getOurTabs() {
  const { ourTabs } = await chrome.storage.session.get("ourTabs");
  return new Set(Array.isArray(ourTabs) ? ourTabs : []);
}
async function setOurTab(tabId, on) {
  const tabs = await getOurTabs();
  if (on) tabs.add(tabId); else tabs.delete(tabId);
  await chrome.storage.session.set({ ourTabs: [...tabs] });
}

chrome.runtime.onStartup.addListener(async () => {
  for (const a of await chrome.alarms.getAll()) {
    if (a.name.startsWith("close:")) chrome.alarms.clear(a.name);
  }
});

// Extension API calls keep the worker alive during long waits.
let keepAliveTimer = null;
function keepAlive(on) {
  if (on && !keepAliveTimer) {
    keepAliveTimer = setInterval(() => chrome.runtime.getPlatformInfo(), 20_000);
  } else if (!on && keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Messages
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg) return;
  const fromPanel = (sender.url || "").startsWith(chrome.runtime.getURL("sidepanel.html"));
  const fromGmail = !!sender.tab && (sender.url || "").startsWith(GMAIL);

  if (msg.type === "start" && fromPanel) {
    startRun(msg.windowId, msg.resend === true).then(
      (info) => sendResponse({ ok: true, ...info }),
      (e) => sendResponse({ ok: false, error: String(e.message || e) })
    );
    return true;
  }
  if (msg.type === "stop" && fromPanel) {
    stopFlag = true;
    if (!running) update((run) => { run.active = false; run.countdown = null; });
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === "sendClicked" && fromGmail) {
    const tabId = sender.tab.id;
    update((run) => {
      const it = run.items.find((x) => x.tabId === tabId);
      if (it) it.sendClicked = true;
    });
    return;
  }
  if (msg.type === "userSent" && fromGmail) {
    markUserSent(sender.tab.id, "Sent by you");
    return;
  }
});

async function markUserSent(tabId, detail) {
  const s = await getSettings();
  let found = false;
  await update((run) => {
    const it = run.items.find((x) => x.tabId === tabId && x.status === "ready");
    if (it) {
      it.status = "sent";
      it.detail = detail;
      found = true;
    }
  });
  if (found && s.closeTabs) scheduleClose(tabId);
}

// Manual mode: leaving the compose page counts as sent only after the Send click.
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (!info.url || !(await getOurTabs()).has(tabId)) return;
  if (!info.url.startsWith(GMAIL) || info.url.includes("view=cm")) return;
  const run = await readRun();
  const it = run && run.items.find((x) => x.tabId === tabId && x.status === "ready");
  if (!it) return;
  if (it.sendClicked) {
    markUserSent(tabId, "Sent by you");
  } else {
    update((r) => {
      const x = r.items.find((y) => y.tabId === tabId && y.status === "ready");
      if (x) { x.status = "skipped"; x.detail = "Left the compose page without sending"; }
    });
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (!(await getOurTabs()).has(tabId)) return;
  setOurTab(tabId, false);
  update((run) => {
    const it = run.items.find((x) => x.tabId === tabId && x.status === "ready");
    if (!it) return;
    if (it.sendClicked) {
      it.status = "error";
      it.detail = "Tab closed right after Send. Check your Sent folder.";
    } else {
      it.status = "skipped";
      it.detail = "Tab closed without sending";
    }
  });
});

// Tab closing
function scheduleClose(tabId) {
  chrome.alarms.create(`close:${tabId}`, { when: Date.now() + CLOSE_AFTER_MS });
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (!alarm.name.startsWith("close:")) return;
  const tabId = Number(alarm.name.slice(6));
  if (!(await getOurTabs()).has(tabId)) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  // Only close it if it's still a Gmail tab (the user may have reused it).
  if (tab && tab.url && tab.url.startsWith(GMAIL)) chrome.tabs.remove(tabId).catch(() => {});
});

// The run
async function startRun(windowId, resend) {
  if (running) throw new Error("Already running.");
  running = true; // set before any await so a double click can't start two runs
  try {
    const s = await getSettings();
    const { recipients } = await chrome.storage.local.get("recipients");
    const list = [];
    const seen = new Set();
    for (const raw of Array.isArray(recipients) ? recipients : []) {
      const e = String(raw || "").trim();
      if (!e) continue;
      if (!isValidEmail(e)) throw new Error(`Not a valid email: ${e}`);
      if (!seen.has(e.toLowerCase())) {
        seen.add(e.toLowerCase());
        list.push(e);
      }
    }
    if (!list.length) throw new Error("Add at least one email.");
    if (!s.subject.trim()) throw new Error("Set up your message first.");
    const files = await loadFiles();
    if (!files.length) throw new Error("Add your CV first.");

    // Don't email the same company twice unless asked to.
    const prev = await readRun();
    const done = new Set(
      (prev?.items || [])
        .filter((x) => x.status === "sent" || x.status === "ready")
        .map((x) => x.email.toLowerCase())
    );
    const todo = resend ? list : list.filter((e) => !done.has(e.toLowerCase()));
    if (!todo.length) throw new Error("All of these were already sent.");

    await replaceRun({
      id: Date.now(),
      active: true,
      autoSend: s.autoSend,
      items: todo.map((email) => ({ email, status: "queued", detail: "", tabId: null })),
      skipped: list.length - todo.length,
      countdown: null,
    });
    runQueue(s, files, windowId); // don't await: the panel gets its answer now
    return { skipped: list.length - todo.length };
  } catch (e) {
    running = false;
    throw e;
  }
}

async function waitForFreeSlot(i) {
  let noted = false;
  while (!stopFlag) {
    const run = await readRun();
    const open = run ? run.items.filter((x) => x.status === "ready").length : 0;
    if (open < MAX_OPEN_TABS) return;
    if (!noted) {
      noted = true;
      await update((r) => {
        r.items[i].detail = `Waiting: ${open} emails are open. Send or close one to continue.`;
      });
    }
    await sleep(1000);
  }
}

async function runQueue(s, files, windowId) {
  running = true;
  stopFlag = false;
  keepAlive(true);
  try {
    const payload = await Promise.all(
      files.map(async (f) => ({ name: f.name, type: f.type, b64: await blobToBase64(f.blob) }))
    );
    const total = (await readRun()).items.length;

    for (let i = 0; i < total; i++) {
      if (stopFlag) break;
      if (!s.autoSend) {
        await waitForFreeSlot(i);
        if (stopFlag) break;
      }
      const email = (await readRun()).items[i].email;
      await update((r) => Object.assign(r.items[i], { status: "working", detail: "Opening Gmail…" }));

      let tabId = null;
      let sendAttempted = false;
      try {
        tabId = await openCompose(email, s, windowId);
        await update((r) => { r.items[i].tabId = tabId; r.items[i].detail = "Attaching CV…"; });

        const prep = await tabMessage(tabId, {
          type: "prepare",
          files: payload,
          expectAccount: s.accountEmail,
          watchManualSend: !s.autoSend,
        }, 240_000);
        if (!prep?.ok) throw new Error(prep?.error || "Couldn't prepare the email.");

        if (!s.autoSend) {
          await update((r) => Object.assign(r.items[i], { status: "ready", detail: "Ready. Review and send it in its tab." }));
          await sleep(1200);
          continue;
        }

        if (stopFlag) {
          await update((r) => Object.assign(r.items[i], { status: "ready", detail: "Stopped before sending. Ready in its tab." }));
          break;
        }

        await update((r) => { r.items[i].detail = "Sending…"; });
        sendAttempted = true;
        const res = await sendInTab(tabId);
        if (!res.ok) throw new Error(res.error);
        await update((r) => Object.assign(r.items[i], { status: "sent", detail: "Sent" }));
        if (s.closeTabs) scheduleClose(tabId);
      } catch (e) {
        // The tab (if any) is left open so you can see what happened.
        await update((r) => Object.assign(r.items[i], { status: "error", detail: String(e.message || e) }));
      }
      // Keep the pause even after an error: the email may have gone out.
      if (s.autoSend && sendAttempted && i < total - 1 && !stopFlag) await countdown(s.delaySec);
    }
    if (stopFlag) {
      await update((r) => {
        for (const it of r.items) if (it.status === "queued") { it.status = "skipped"; it.detail = "Stopped"; }
      });
    }
  } catch (e) {
    await update((r) => {
      for (const it of r.items) if (it.status === "queued" || it.status === "working") {
        it.status = "error"; it.detail = String(e.message || e);
      }
    });
  } finally {
    running = false;
    keepAlive(false);
    await update((r) => { r.active = false; r.countdown = null; });
  }
}

async function countdown(sec) {
  const total = sec * 1000;
  const until = Date.now() + total;
  await update((r) => { r.countdown = { until, total }; });
  while (Date.now() < until && !stopFlag) await sleep(400);
  await update((r) => { r.countdown = null; });
}

// Gmail tab helpers
const enc = encodeURIComponent;

async function openCompose(email, s, windowId) {
  const url =
    `${GMAIL}mail/u/${s.account}/?view=cm&fs=1&tf=1` +
    `&to=${enc(email)}&su=${enc(s.subject)}&body=${enc(s.body)}`;
  const opts = { url, active: false };
  if (Number.isInteger(windowId)) opts.windowId = windowId;
  const tab = await chrome.tabs.create(opts).catch(() => chrome.tabs.create({ url, active: false }));
  await setOurTab(tab.id, true);
  await waitForGmailTab(tab.id);
  return tab.id;
}

function waitForGmailTab(tabId, timeout = 45_000) {
  return new Promise((resolve, reject) => {
    const done = (fn, v) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      chrome.tabs.onRemoved.removeListener(onRem);
      fn(v);
    };
    const check = (tab) => {
      if (tab.status !== "complete") return;
      // We can only see URLs on mail.google.com; anything else is the Google sign-in page.
      if (tab.url && tab.url.startsWith(GMAIL + "mail/")) done(resolve);
      else done(reject, new Error("Not signed in to this Gmail account. Sign in, then try again."));
    };
    const onUpd = (id, _info, tab) => { if (id === tabId) check(tab); };
    const onRem = (id) => { if (id === tabId) done(reject, new Error("The tab was closed.")); };
    const timer = setTimeout(() => done(reject, new Error("Gmail took too long to open.")), timeout);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.onRemoved.addListener(onRem);
    chrome.tabs.get(tabId).then(check, () => done(reject, new Error("The tab was closed.")));
  }).then(async () => {
    const end = Date.now() + 20_000;
    while (Date.now() < end) {
      try {
        const r = await chrome.tabs.sendMessage(tabId, { type: "ping" });
        if (r?.ok) return;
      } catch { /* not ready yet */ }
      await sleep(500);
    }
    throw new Error("Couldn't connect to the Gmail tab. Reload the extension and try again.");
  });
}

function tabMessage(tabId, msg, timeout) {
  let timer;
  return Promise.race([
    chrome.tabs.sendMessage(tabId, msg),
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("Gmail took too long.")), timeout); }),
  ]).finally(() => clearTimeout(timer));
}

async function sendInTab(tabId) {
  try {
    return await tabMessage(tabId, { type: "send" }, 70_000);
  } catch {
    // The page may have navigated away after sending, which ends the content script.
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return { ok: false, error: "The tab was closed before sending finished." };
    if (tab.url && tab.url.startsWith(GMAIL + "mail/") && !tab.url.includes("view=cm")) return { ok: true };
    return { ok: false, error: "Couldn't confirm it was sent. Check this tab." };
  }
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}
