
export const DEFAULTS = {
  subject: "",
  body: "",
  autoSend: false,
  closeTabs: true,
  delaySec: 30,
  account: "0",        // Gmail account index (/mail/u/<n>/)
  accountEmail: "",    // e-mail of that account, used to double-check the right account opened
};

export const MIN_DELAY_SEC = 30;
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024; // Gmail limit is 25 MB incl. encoding

// An email must not be glued to other characters on the left (e.g. "a&b@x.com"
// is rejected instead of silently becoming "b@x.com").
const EMAIL_SRC =
  String.raw`(?<![\w.+'%&/=-])[A-Za-z0-9._%+'-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,24}(?![A-Za-z0-9])`;

export function extractEmails(text) {
  const re = new RegExp(EMAIL_SRC, "g");
  const seen = new Set();
  const out = [];
  for (const m of String(text || "").matchAll(re)) {
    let e = m[0];
    // Text copied from PDFs often glues words: "hr@acme.comPhone" -> "hr@acme.com"
    const glued = e.match(/^(.*\.)([a-z]{2,24})([A-Z][A-Za-z]*)$/);
    if (glued) e = glued[1] + glued[2];
    e = e.replace(/^'+/, ""); // quoted lists like ['hr@acme.com']
    const local = e.split("@")[0];
    if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) continue;
    const key = e.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(e);
    }
  }
  return out;
}

export function isValidEmail(value) {
  const t = String(value || "").trim();
  const found = extractEmails(t);
  return found.length === 1 && found[0] === t;
}

export function cleanSettings(raw) {
  const s = { ...DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) };
  s.subject = typeof s.subject === "string" ? s.subject : "";
  s.body = typeof s.body === "string" ? s.body : "";
  s.autoSend = s.autoSend === true;
  s.closeTabs = s.closeTabs !== false;
  let d = s.delaySec === "" || s.delaySec === null ? NaN : Number(s.delaySec);
  if (!Number.isFinite(d)) d = DEFAULTS.delaySec;
  s.delaySec = Math.min(600, Math.max(MIN_DELAY_SEC, Math.round(d)));
  s.account = /^\d{1,2}$/.test(String(s.account)) ? String(s.account) : "0";
  s.accountEmail = typeof s.accountEmail === "string" ? s.accountEmail.toLowerCase() : "";
  return s;
}

export async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return cleanSettings(settings);
}

export async function saveSettings(patch) {
  const cur = await getSettings();
  const next = cleanSettings({ ...cur, ...patch });
  await chrome.storage.local.set({ settings: next });
  return next;
}

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
