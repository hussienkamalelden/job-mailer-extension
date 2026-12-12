// The CV files themselves (not their paths) live in IndexedDB, inside this browser only.

const DB_NAME = "jobmailer";
const STORE = "files";
const KEY = "attachments";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function run(mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => {
          db.close();
          resolve(req ? req.result : undefined);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      })
  );
}

/** files: [{name, type, size, blob}] */
export function saveFiles(files) {
  return run("readwrite", (s) => s.put(files, KEY));
}

export async function loadFiles() {
  const v = await run("readonly", (s) => s.get(KEY));
  return Array.isArray(v) ? v : [];
}
