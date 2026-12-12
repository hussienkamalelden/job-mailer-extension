import { extractEmails, isValidEmail, getSettings, saveSettings, formatBytes, MAX_TOTAL_BYTES, MIN_DELAY_SEC } from "./shared.js";
import { saveFiles, loadFiles } from "./db.js";

const $ = (id) => document.getElementById(id);
const EMAIL_IN_TITLE = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/g;

let settings;
let recipients = [""];
let run = null;
let accounts = {};   // { "0": "me@gmail.com", ... }
let cvMeta = [];     // [{name, size}]
let pendingFiles = null;

// Init
init();

async function init() {
  settings = await getSettings();
  const st = await chrome.storage.local.get(["recipients", "run", "accounts", "cvMeta"]);
  recipients = Array.isArray(st.recipients) && st.recipients.length ? st.recipients.map(String) : [""];
  run = st.run || null;
  accounts = st.accounts && typeof st.accounts === "object" ? st.accounts : {};
  cvMeta = Array.isArray(st.cvMeta) ? st.cvMeta : [];

  bindStatic();
  renderRows();
  renderOptions();
  renderSetup();
  await scanAccounts();
  renderRun();

  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== "local") return;
    if (ch.run) { run = ch.run.newValue || null; renderRun(); }
  });
  // New Gmail tabs may reveal more signed-in accounts.
  chrome.tabs.onUpdated.addListener((_id, info, tab) => {
    if (info.status === "complete" && tab.url && tab.url.startsWith("https://mail.google.com/mail/")) scanAccounts();
  });
  setInterval(tickProgress, 250);
}

// Recipients
let saveTimer = null;
function saveRecipients(now = false) {
  clearTimeout(saveTimer);
  const doSave = () => chrome.storage.local.set({ recipients });
  if (now) return doSave();
  saveTimer = setTimeout(doSave, 150);
}

const isRunning = () => !!(run && run.active);

function statusFor(email) {
  if (!run || !email) return null;
  const e = email.trim().toLowerCase();
  return run.items.find((it) => it.email.toLowerCase() === e) || null;
}

const ICON = { queued: "•", working: "", ready: "✎", sent: "✓", error: "!", skipped: "–" };

function renderRows(focusIndex = null) {
  const box = $("rows");
  const active = document.activeElement;
  const inputs = [...box.querySelectorAll("input")];
  const keep = focusIndex === null && inputs.includes(active)
    ? { i: inputs.indexOf(active), a: active.selectionStart, b: active.selectionEnd }
    : null;
  box.textContent = "";
  const locked = isRunning();

  recipients.forEach((value, i) => {
    const row = document.createElement("div");
    row.className = "row";
    const main = document.createElement("div");
    main.className = "row-main";

    const input = document.createElement("input");
    input.type = "text";
    input.inputMode = "email";
    input.className = "field";
    input.placeholder = "hr@company.com";
    input.value = value;
    input.disabled = locked;
    input.spellcheck = false;
    input.autocomplete = "off";
    input.addEventListener("input", () => {
      recipients[i] = input.value;
      input.classList.remove("invalid");
      saveRecipients();
      updateCount();
    });
    input.addEventListener("blur", () => markValidity(input));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        recipients.splice(i + 1, 0, "");
        saveRecipients();
        renderRows(i + 1);
      }
    });
    input.addEventListener("paste", (e) => onPaste(e, i, input));
    main.appendChild(input);

    const it = statusFor(value);
    if (it) {
      const st = document.createElement("span");
      st.className = `st ${it.status}`;
      st.textContent = ICON[it.status] ?? "";
      st.title = it.detail || it.status;
      if (it.tabId != null && ["ready", "sent", "error"].includes(it.status)) {
        st.title += " (click to open the tab)";
        st.addEventListener("click", () => chrome.tabs.update(it.tabId, { active: true }).catch(() => {}));
      }
      main.appendChild(st);
    }

    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "icon-btn";
    rm.textContent = "✕";
    rm.title = "Remove";
    rm.disabled = locked;
    rm.addEventListener("click", () => {
      recipients.splice(i, 1);
      if (!recipients.length) recipients = [""];
      saveRecipients();
      renderRows();
    });
    main.appendChild(rm);
    row.appendChild(main);

    if (it && it.detail && it.status !== "queued") {
      const d = document.createElement("div");
      d.className = `detail ${it.status}`;
      d.textContent = it.detail;
      row.appendChild(d);
    }
    box.appendChild(row);
    if (focusIndex === i) setTimeout(() => input.focus(), 0);
    if (keep && keep.i === i) {
      input.focus();
      try { input.setSelectionRange(keep.a, keep.b); } catch { /* ignore */ }
    }
  });

  $("addRow").disabled = locked;
  $("clearAll").disabled = locked;
  const anySent = recipients.some((r) => statusFor(r)?.status === "sent");
  $("removeSent").classList.toggle("hidden", !anySent || locked);
  updateCount();
}

function markValidity(input) {
  const v = input.value.trim();
  const bad = !!v && !isValidEmail(v);
  input.classList.toggle("invalid", bad);
  const inputs = [...document.querySelectorAll("#rows input")];
  const dup = !bad && !!v && inputs.some((o) => o !== input && o.value.trim().toLowerCase() === v.toLowerCase());
  input.classList.toggle("dup", dup);
  input.title = bad ? "Not a valid email" : dup ? "Already in the list" : "";
}

function updateCount() {
  const n = recipients.filter((r) => isValidEmail(r)).length;
  $("count").textContent = String(n);
}

// Pasted emails become one row each; anything else is pasted normally.
function clipboardText(e) {
  const cd = e.clipboardData;
  if (!cd) return "";
  let text = cd.getData("text/plain") || cd.getData("text") || "";
  if (!text.trim()) {
    const html = cd.getData("text/html");
    if (html) text = new DOMParser().parseFromString(html, "text/html").body.textContent || "";
  }
  return text;
}

function onPaste(e, i, input) {
  const text = clipboardText(e);
  const emails = extractEmails(text);
  if (!emails.length) return; // plain text: let the browser paste it

  e.preventDefault();
  const current = input.value.trim();
  const others = new Set(
    recipients.map((r, k) => (k === i ? "" : r.trim().toLowerCase())).filter(Boolean)
  );
  const fresh = [];
  const dups = [];
  for (const x of emails) (others.has(x.toLowerCase()) ? dups : fresh).push(x);

  if (!current || !isValidEmail(current)) {
    // empty or half-typed row: the pasted email(s) replace it
    recipients.splice(i, 1, ...(fresh.length ? fresh : [current]));
  } else {
    // row already has a valid email: keep it, add the new ones below
    recipients.splice(i + 1, 0, ...fresh);
  }
  if (recipients[recipients.length - 1].trim()) recipients.push("");
  saveRecipients(true);
  renderRows(fresh.length ? recipients.length - 1 : i);

  if (dups.length) {
    flashRows(dups);
    setStatus(`Already in the list: ${dups.join(", ")}`, "warn");
  } else {
    setStatus("", "info");
  }
}

function flashRows(emails) {
  const want = new Set(emails.map((x) => x.toLowerCase()));
  document.querySelectorAll("#rows input").forEach((inp) => {
    if (want.has(inp.value.trim().toLowerCase())) {
      inp.classList.remove("flash");
      void inp.offsetWidth; // restart the animation
      inp.classList.add("flash");
      inp.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  });
}

// Accounts
async function scanAccounts() {
  try {
    const tabs = await chrome.tabs.query({ url: "https://mail.google.com/mail/*" });
    let changed = false;
    for (const t of tabs) {
      const idx = (t.url || "").match(/\/mail\/u\/(\d{1,2})(?:[/?#]|$)/);
      // The account is the last address in the title ("Subject - me@x.com - Gmail").
      const all = (t.title || "").match(EMAIL_IN_TITLE);
      const em = all ? all[all.length - 1].toLowerCase() : "";
      if (idx && em && accounts[idx[1]] !== em) {
        accounts[idx[1]] = em;
        changed = true;
      }
    }
    if (changed) await chrome.storage.local.set({ accounts });
  } catch { /* ignore */ }
  renderAccounts();
}

function renderAccounts() {
  const sel = $("account");
  sel.textContent = "";
  const keys = Object.keys(accounts).sort((a, b) => a - b);
  if (!keys.length) {
    const o = new Option("Default Gmail account", "0");
    sel.add(o);
    $("accHint").textContent = "Open Gmail in a tab once and your accounts will show up here.";
  } else {
    for (const k of keys) sel.add(new Option(accounts[k], k));
    if (keys.length === 1) $("accHint").textContent = "Signed in to another Gmail? Open it in a tab once and press ↻.";
    else $("accHint").textContent = "";
  }
  if (![...sel.options].some((o) => o.value === settings.account)) {
    sel.value = sel.options[0].value;
    persistAccount();
  } else {
    sel.value = settings.account;
  }
  sel.disabled = isRunning();
}

async function persistAccount() {
  const idx = $("account").value;
  settings = await saveSettings({ account: idx, accountEmail: accounts[idx] || "" });
}

// Options
function renderOptions() {
  $("autoSend").checked = settings.autoSend;
  $("closeTabs").checked = settings.closeTabs;
  $("delay").value = settings.delaySec;
  $("delay").min = MIN_DELAY_SEC;
  const off = !settings.autoSend;
  $("delayRow").classList.toggle("off", off);
  const locked = isRunning();
  $("delay").disabled = off || locked;
  $("autoSend").disabled = locked;
  $("closeTabs").disabled = locked;
}

// Setup (message + CV)
function renderSetup() {
  const ms = $("msgSummary");
  if (settings.subject.trim()) {
    ms.textContent = `✓ ${settings.subject}`;
    ms.className = "setup-val ok";
    $("editMsg").textContent = "Edit";
  } else {
    ms.textContent = "Not set up yet";
    ms.className = "setup-val missing";
    $("editMsg").textContent = "Set up";
  }
  const cs = $("cvSummary");
  if (cvMeta.length) {
    cs.textContent = "✓ " + cvMeta.map((f) => `${f.name} (${formatBytes(f.size)})`).join(", ");
    cs.className = "setup-val ok";
    $("editCv").textContent = "Edit";
  } else {
    cs.textContent = "Not set up yet";
    cs.className = "setup-val missing";
    $("editCv").textContent = "Set up";
  }
  $("editMsg").disabled = isRunning();
  $("editCv").disabled = isRunning();
}

function openSheet(id) { $(id).classList.remove("hidden"); }
function closeSheets() {
  document.querySelectorAll(".overlay").forEach((o) => o.classList.add("hidden"));
  pendingFiles = null;
}

async function openCvSheet() {
  const files = await loadFiles();
  pendingFiles = files.map((f) => ({ ...f }));
  renderCvList();
  $("cvErr").textContent = "";
  openSheet("cvSheet");
}

function renderCvList() {
  const box = $("cvList");
  box.textContent = "";
  for (const [i, f] of pendingFiles.entries()) {
    const d = document.createElement("div");
    d.className = "file";
    const nm = document.createElement("span");
    nm.className = "nm";
    nm.textContent = `📄 ${f.name}`;
    nm.title = f.name;
    const sz = document.createElement("span");
    sz.className = "sz";
    sz.textContent = formatBytes(f.size);
    const rm = document.createElement("button");
    rm.className = "icon-btn";
    rm.type = "button";
    rm.textContent = "✕";
    rm.title = "Remove";
    rm.addEventListener("click", () => { pendingFiles.splice(i, 1); renderCvList(); });
    d.append(nm, sz, rm);
    box.appendChild(d);
  }
}

function addPendingFiles(list) {
  if (!pendingFiles) pendingFiles = [];
  $("cvErr").textContent = "";
  for (const f of list) {
    if (!/\.(pdf|doc|docx)$/i.test(f.name)) {
      $("cvErr").textContent = `"${f.name}" isn't a PDF or Word file.`;
      continue;
    }
    pendingFiles = pendingFiles.filter((p) => p.name !== f.name);
    pendingFiles.push({ name: f.name, type: f.type, size: f.size, blob: f });
  }
  const total = pendingFiles.reduce((s, f) => s + f.size, 0);
  if (total > MAX_TOTAL_BYTES) $("cvErr").textContent = `Too big: ${formatBytes(total)}. Gmail allows about 20 MB.`;
  renderCvList();
}

// Run / progress
function setStatus(text, kind = "info") {
  const s = $("status");
  s.textContent = text;
  s.className = `status ${kind}`;
}

let lastRowsSig = "";
function renderRun() {
  const active = isRunning();
  const sig = JSON.stringify([active, run && run.id, run && run.items.map((x) => [x.status, x.detail, x.tabId])]);
  const btn = $("start");
  btn.textContent = active ? "Stop" : "Start";
  btn.classList.toggle("stop", active);
  if (sig !== lastRowsSig) {
    lastRowsSig = sig;
    renderRows();
  }
  renderOptions();
  renderSetup();
  $("account").disabled = active;
  $("refreshAcc").disabled = active;

  if (!run) { $("progress").classList.add("hidden"); return; }
  const items = run.items;
  const sent = items.filter((x) => x.status === "sent").length;
  const ready = items.filter((x) => x.status === "ready").length;
  const bad = items.filter((x) => x.status === "error").length;
  const skipped = items.filter((x) => x.status === "skipped").length;

  if (active) {
    $("progress").classList.remove("hidden");
    setStatus("", "info");
  } else {
    $("progress").classList.add("hidden");
    const parts = [];
    if (sent) parts.push(`${sent} sent`);
    if (ready) parts.push(`${ready} waiting for you in their tabs`);
    if (bad) parts.push(`${bad} need attention`);
    if (skipped) parts.push(`${skipped} skipped`);
    if (parts.length) setStatus(`Done: ${parts.join(" · ")}`, bad ? "warn" : "ok");
  }
  tickProgress();
}

function tickProgress() {
  if (!run || !run.active) return;
  const items = run.items;
  const total = items.length;
  const finished = items.filter((x) => !["queued", "working"].includes(x.status)).length;
  const cd = run.countdown;
  if (cd) {
    const left = Math.max(0, cd.until - Date.now());
    $("pLabel").textContent = `Next email (${finished + 1} of ${total})`;
    $("pTime").textContent = `${Math.ceil(left / 1000)}s`;
    $("pFill").style.width = `${100 - (left / cd.total) * 100}%`;
  } else {
    const cur = items.find((x) => x.status === "working");
    $("pLabel").textContent = cur ? `${cur.detail || "Working…"}` : "Working…";
    $("pTime").textContent = `${Math.min(finished + 1, total)} of ${total}`;
    $("pFill").style.width = `${(finished / total) * 100}%`;
  }
}

let starting = false;

async function onStart() {
  if (isRunning()) {
    await chrome.runtime.sendMessage({ type: "stop" });
    setStatus("Stopping after the current email…", "info");
    return;
  }
  if (starting) return;
  let firstBad = null;
  document.querySelectorAll("#rows input").forEach((inp) => {
    markValidity(inp);
    if (!firstBad && inp.classList.contains("invalid")) firstBad = inp;
  });
  if (firstBad) { firstBad.focus(); return setStatus("Fix the highlighted email(s).", "err"); }
  const list = uniqueRecipients();
  if (!list.length) return setStatus("Add at least one email.", "err");
  if (!settings.subject.trim()) { setStatus("Set up your message first.", "err"); return openMsgSheet(); }
  if (!cvMeta.length) { setStatus("Add your CV first.", "err"); return openCvSheet(); }

  const already = list.filter((e) => ["sent", "ready"].includes(statusFor(e)?.status));
  if (settings.autoSend || already.length) openReview(list, already);
  else startRun(false);
}

function uniqueRecipients() {
  const seen = new Set();
  return recipients
    .map((r) => r.trim())
    .filter((r) => isValidEmail(r) && !seen.has(r.toLowerCase()) && seen.add(r.toLowerCase()));
}

// Final check before sending: who, from which account, what subject, which CV.
function openReview(list, already) {
  const auto = settings.autoSend;
  $("reviewTitle").textContent = auto ? "Ready to send?" : "Some emails were already sent";
  const rows = [
    ["To", `${list.length} ${list.length === 1 ? "company" : "companies"}, one email each`],
    ["From", accounts[settings.account] || "Default Gmail account"],
    ["Subject", settings.subject],
    ["CV", cvMeta.map((f) => f.name).join(", ")],
  ];
  if (auto) rows.push(["Pause", `${settings.delaySec} seconds between emails`]);
  const box = $("reviewRows");
  box.textContent = "";
  for (const [k, v] of rows) {
    const r = document.createElement("div");
    r.className = "rv";
    const a = document.createElement("span");
    a.className = "rv-k";
    a.textContent = k;
    const b = document.createElement("span");
    b.className = "rv-v";
    b.textContent = v;
    b.title = v;
    r.append(a, b);
    box.appendChild(r);
  }
  const resend = $("resendIn");
  resend.checked = false;
  $("resendRow").classList.toggle("hidden", !already.length);
  $("resendText").textContent =
    `${already.length} of them ${already.length === 1 ? "was" : "were"} already sent before. Send again to ${already.length === 1 ? "it" : "them"}`;

  const label = () => {
    const n = resend.checked ? list.length : list.length - already.length;
    $("reviewGo").textContent = auto ? `Send ${n} email${n === 1 ? "" : "s"}` : `Open ${n} email${n === 1 ? "" : "s"}`;
    $("reviewGo").disabled = n === 0;
  };
  resend.onchange = label;
  label();
  openSheet("reviewSheet");
}

async function startRun(resend) {
  if (starting) return;
  starting = true;
  $("start").disabled = true;
  try {
    await saveRecipients(true);
    const win = await chrome.windows.getCurrent().catch(() => null);
    const res = await chrome.runtime.sendMessage({ type: "start", windowId: win?.id, resend });
    if (!res?.ok) setStatus(res?.error || "Couldn't start.", "err");
    else if (res.skipped) setStatus(`Skipped ${res.skipped} already sent.`, "info");
  } finally {
    starting = false;
    $("start").disabled = false;
  }
}

function openMsgSheet() {
  $("subjectIn").value = settings.subject;
  $("bodyIn").value = settings.body;
  openSheet("msgSheet");
  setTimeout(() => $("subjectIn").focus(), 50);
}

// Events
function bindStatic() {
  $("addRow").addEventListener("click", () => {
    // Reuse an empty row if there is one, instead of piling up blank rows.
    let idx = recipients.findIndex((r) => !r.trim());
    if (idx === -1) {
      recipients.push("");
      idx = recipients.length - 1;
      saveRecipients();
    }
    renderRows(idx);
  });
  $("clearAll").addEventListener("click", () => {
    recipients = [""];
    saveRecipients(true);
    renderRows(0);
  });
  $("removeSent").addEventListener("click", () => {
    recipients = recipients.filter((r) => statusFor(r)?.status !== "sent");
    if (!recipients.length) recipients = [""];
    saveRecipients(true);
    renderRows();
  });

  $("account").addEventListener("change", persistAccount);
  $("refreshAcc").addEventListener("click", scanAccounts);

  $("autoSend").addEventListener("change", async (e) => {
    settings = await saveSettings({ autoSend: e.target.checked });
    renderOptions();
  });
  $("closeTabs").addEventListener("change", async (e) => {
    settings = await saveSettings({ closeTabs: e.target.checked });
  });
  $("delay").addEventListener("change", async (e) => {
    settings = await saveSettings({ delaySec: e.target.value });
    $("delay").value = settings.delaySec;
  });

  $("editMsg").addEventListener("click", openMsgSheet);
  $("saveMsg").addEventListener("click", async () => {
    const subject = $("subjectIn").value.trim();
    if (!subject) { $("subjectIn").classList.add("invalid"); $("subjectIn").focus(); return; }
    $("subjectIn").classList.remove("invalid");
    settings = await saveSettings({ subject, body: $("bodyIn").value.replace(/\s+$/, "") });
    renderSetup();
    closeSheets();
    setStatus("Message saved.", "ok");
  });

  $("editCv").addEventListener("click", openCvSheet);
  $("cvIn").addEventListener("change", (e) => { addPendingFiles([...e.target.files]); e.target.value = ""; });
  const drop = $("drop");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    addPendingFiles([...e.dataTransfer.files]);
  });
  $("saveCv").addEventListener("click", async () => {
    const total = pendingFiles.reduce((s, f) => s + f.size, 0);
    if (total > MAX_TOTAL_BYTES) return;
    if (!pendingFiles.length) { $("cvErr").textContent = "Choose your CV file."; return; }
    await saveFiles(pendingFiles.map(({ name, type, size, blob }) => ({ name, type, size, blob })));
    cvMeta = pendingFiles.map(({ name, size }) => ({ name, size }));
    await chrome.storage.local.set({ cvMeta });
    renderSetup();
    closeSheets();
    setStatus("CV saved.", "ok");
  });

  document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeSheets));
  document.querySelectorAll(".overlay").forEach((o) =>
    o.addEventListener("mousedown", (e) => { if (e.target === o) closeSheets(); })
  );
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSheets(); });

  $("start").addEventListener("click", onStart);
  $("reviewGo").addEventListener("click", () => {
    const resend = $("resendIn").checked;
    closeSheets();
    startRun(resend);
  });
}
