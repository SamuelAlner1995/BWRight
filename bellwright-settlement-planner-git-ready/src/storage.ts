import { PlannerProject } from "./types";

const DB_NAME = "bellwright-settlement-planner";
const DB_VERSION = 1;
const STORE_NAME = "planner";
const PROJECT_KEY = "project";

interface StoredValue<T> {
  key: string;
  value: T;
}

const openDatabase = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "key" });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Unable to open IndexedDB."));
  });

const runTransaction = async <T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore, resolve: (value: T) => void, reject: (reason?: unknown) => void) => void,
) => {
  const db = await openDatabase();

  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, mode);
    const store = transaction.objectStore(STORE_NAME);

    transaction.oncomplete = () => db.close();
    transaction.onerror = () => {
      db.close();
      reject(transaction.error ?? new Error("IndexedDB transaction failed."));
    };
    transaction.onabort = () => {
      db.close();
      reject(transaction.error ?? new Error("IndexedDB transaction aborted."));
    };

    action(store, resolve, reject);
  });
};

export const loadStoredProject = () =>
  runTransaction<PlannerProject | null>("readonly", (store, resolve, reject) => {
    const request = store.get(PROJECT_KEY);
    request.onsuccess = () => {
      const result = request.result as StoredValue<PlannerProject> | undefined;
      resolve(result?.value ?? null);
    };
    request.onerror = () => reject(request.error ?? new Error("Unable to read saved planner data."));
  });

export const saveStoredProject = (project: PlannerProject) =>
  runTransaction<void>("readwrite", (store, resolve, reject) => {
    const request = store.put({ key: PROJECT_KEY, value: project });
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error("Unable to save planner data."));
  });

export const clearStoredProject = () =>
  runTransaction<void>("readwrite", (store, resolve, reject) => {
    const request = store.delete(PROJECT_KEY);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error("Unable to clear planner data."));
  });
