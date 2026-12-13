// Runs on Gmail but only acts when the background worker asks it to,
// in a compose tab that the extension opened.
(() => {
  if (window.__jobMailerLoaded) return;
  window.__jobMailerLoaded = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isVisible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const nfc = (s) => String(s || "").normalize("NFC");
  const isMac = /Mac/i.test(navigator.platform || navigator.userAgent);

  async function waitFor(fn, timeout, step = 300) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(step);
    }
    return null;
  }

  const subjectBox = () => document.querySelector("input[name='subjectbox']");
  const composeRoot = (subj) => (subj && subj.closest("[role='dialog']")) || document.body;

  function findSendButton(root) {
    const btns = [...root.querySelectorAll("div[role='button']")];
    return (
      btns.find((b) => b.classList.contains("aoO")) ||
      btns.find((b) => /(ctrl|strg|⌘|cmd).*(enter|↵|eingabe|entr)/i.test(b.getAttribute("data-tooltip") || "")) ||
      null
    );
  }

  // The signed-in account is the last address in Gmail's title ("Subject - me@x.com - Gmail").
  function accountFromTitle(title) {
    const all = String(title || "").match(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/g);
    return all ? all[all.length - 1].toLowerCase() : "";
  }

  // Is every file shown as an attachment chip (not just mentioned in the body)?
  // Long names may be shortened by Gmail, so the start of the name is enough.
  function chipsShown(root, names) {
    return names.every((name) => {
      const full = nfc(name);
      const key = full.length > 24 ? full.slice(0, 20) : full;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (!nfc(node.nodeValue).includes(key)) continue;
        const p = node.parentElement;
        if (!p || p.closest("[contenteditable='true'], textarea, script, style, title")) continue;
        if (isVisible(p)) return true;
      }
      return false;
    });
  }

  function uploading(root) {
    return [...root.querySelectorAll("[role='progressbar']")].some(isVisible);
  }

  function b64ToFile(f) {
    const bin = atob(f.b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], f.name, { type: f.type || "application/octet-stream" });
  }

  async function attach(root, files) {
    const names = files.map((f) => f.name);
    const dt = new DataTransfer();
    files.forEach((f) => dt.items.add(f));

    const input =
      root.querySelector("input[type='file'][name='Filedata']") ||
      document.querySelector("input[type='file'][name='Filedata']") ||
      [...document.querySelectorAll("input[type='file']")].find((i) => i.multiple) ||
      document.querySelector("input[type='file']");
    if (input) {
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      // An upload that has started counts too, so the file is never attached twice.
      if (await waitFor(() => chipsShown(root, names) || uploading(root), 8000)) return;
    }
    // Fallback: drop the files onto the message body, like dragging them in.
    const target =
      root.querySelector("div[contenteditable='true'][role='textbox']") ||
      root.querySelector("div[contenteditable='true']");
    if (!target) throw new Error("Couldn't find Gmail's attachment box.");
    for (const type of ["dragenter", "dragover", "drop"]) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    }
    if (!(await waitFor(() => chipsShown(root, names), 10000))) {
      throw new Error("Gmail didn't accept the attachment.");
    }
  }

  const visibleDialogs = () =>
    [...document.querySelectorAll("[role='dialog'], [role='alertdialog']")].filter(
      (d) => isVisible(d) && !d.contains(subjectBox())
    );

  // Watches the compose page after Send. Returns "sent" | "greyed" | "error:<text>" | "none".
  function makeSendWatcher(root) {
    const before = new Set(visibleDialogs());
    const btnNow = () => findSendButton(root);
    const startBtn = btnNow();
    const wasEnabled = !startBtn || startBtn.getAttribute("aria-disabled") !== "true";
    return () => {
      if (document.getElementById("link_vsm")) return "sent"; // Gmail's "View message" link
      const fresh = visibleDialogs().find((d) => !before.has(d));
      if (fresh) return "error:" + (fresh.innerText || "Gmail is asking something in this tab").trim().slice(0, 160);
      if (!subjectBox()) return "sent"; // compose form went away
      const btn = btnNow();
      if (wasEnabled && btn && btn.getAttribute("aria-disabled") === "true") return "greyed";
      return "none";
    };
  }

  // Gmail's full-page compose keeps the form after sending and just greys the
  // Send button. Greyed for 6 s with no new dialog = sent.
  async function waitForSent(state, timeout) {
    const end = Date.now() + timeout;
    let greyedSince = null;
    while (Date.now() < end) {
      const st = state();
      if (st === "sent") return { ok: true };
      if (st.startsWith("error:")) return { ok: false, error: st.slice(6) };
      if (st === "greyed") {
        if (greyedSince === null) greyedSince = Date.now();
        if (Date.now() - greyedSince >= 6000) return { ok: true };
      } else {
        greyedSince = null;
      }
      await sleep(500);
    }
    return { ok: false, error: "Couldn't confirm it was sent. Check this tab." };
  }

  async function prepare(msg) {
    const subj = await waitFor(subjectBox, 40000);
    if (!subj) throw new Error("Gmail's compose window didn't load.");

    if (msg.expectAccount) {
      const shown = await waitFor(() => accountFromTitle(document.title), 6000);
      if (shown && shown !== msg.expectAccount.toLowerCase()) {
        throw new Error(`Opened in a different Gmail account (${shown}). Check "Send from".`);
      }
    }

    const root = composeRoot(subj);
    const files = (msg.files || []).map(b64ToFile);
    if (files.length) {
      await attach(root, files);
      const done = await waitFor(
        () => chipsShown(root, files.map((f) => f.name)) && !uploading(root),
        180000,
        700
      );
      if (!done) throw new Error("The attachment upload didn't finish.");
      await sleep(1000);
    }
    if (msg.watchManualSend) watchForUserSend(root);
    return { ok: true };
  }

  async function send() {
    const subj = subjectBox();
    if (!subj) return { ok: false, error: "The compose window isn't open." };
    const root = composeRoot(subj);
    const state = makeSendWatcher(root);
    const btn = findSendButton(root);
    if (btn) {
      for (const t of ["mousedown", "mouseup", "click"]) {
        btn.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
      }
    } else {
      const ed = root.querySelector("div[contenteditable='true']");
      if (!ed) return { ok: false, error: "Couldn't find the Send button." };
      ed.focus();
      ed.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", code: "Enter", keyCode: 13, which: 13,
        ctrlKey: !isMac, metaKey: isMac, bubbles: true, cancelable: true,
      }));
    }
    return waitForSent(state, 45000);
  }

  // "Wait for me" mode: tell the extension when you click Send, and when it went out.
  function watchForUserSend(root) {
    let clicked = false;
    const onClicked = () => {
      if (clicked) return;
      clicked = true;
      chrome.runtime.sendMessage({ type: "sendClicked" }).catch(() => {});
    };
    document.addEventListener("click", (e) => {
      const btn = findSendButton(root);
      if (btn && btn.contains(e.target)) onClicked();
    }, true);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) onClicked();
    }, true);

    (async () => {
      const state = makeSendWatcher(root);
      const end = Date.now() + 6 * 3600 * 1000;
      let greyedSince = null;
      while (Date.now() < end) {
        const st = state();
        let sent = st === "sent";
        if (st === "greyed") {
          if (greyedSince === null) greyedSince = Date.now();
          sent = Date.now() - greyedSince >= 6000;
        } else {
          greyedSince = null;
        }
        // Only after a Send click (Discard also removes the form), unless Gmail confirms.
        if (sent && (clicked || document.getElementById("link_vsm"))) {
          chrome.runtime.sendMessage({ type: "userSent" }).catch(() => {});
          return;
        }
        await sleep(1000);
      }
    })();
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || !msg) return;
    const reply = (p) =>
      p.then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    if (msg.type === "ping") {
      sendResponse({ ok: true });
    } else if (msg.type === "prepare") {
      reply(prepare(msg));
      return true;
    } else if (msg.type === "send") {
      reply(send());
      return true;
    }
  });
})();
