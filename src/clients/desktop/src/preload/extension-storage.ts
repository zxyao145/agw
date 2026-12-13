import { ipcRenderer, webFrame } from "electron";
import { RpcEndpoint, type RpcPort } from "@agw/extension-sdk";
import {
  EXTENSION_STORAGE_BATCH_BYTES,
  EXTENSION_STORAGE_BATCH_SIZE,
  EXTENSION_STORAGE_PAGE,
  EXTENSION_STORAGE_PORT,
  type StorageDatabase,
  type StorageInventory,
  type StorageRow,
} from "../shared/extension-storage";

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openDatabase<T>(
  name: string,
  action: (database: IDBDatabase) => Promise<T> | T,
  definition?: StorageDatabase,
): Promise<T> {
  const request = indexedDB.open(name, definition?.version);
  request.onblocked = () => window.close();
  request.onupgradeneeded = () => {
    if (!definition) {
      request.transaction!.abort();
      return;
    }
    for (const item of definition.stores) {
      const store = request.result.createObjectStore(item.name, {
        keyPath: item.keyPath,
        autoIncrement: item.autoIncrement,
      });
      for (const index of item.indexes) {
        store.createIndex(index.name, index.keyPath, {
          unique: index.unique,
          multiEntry: index.multiEntry,
        });
      }
    }
  };
  return requestResult(request).then(async (database) => {
    try {
      return await action(database);
    } finally {
      database.close();
    }
  });
}

function fileRoot(): Promise<FileSystemDirectoryHandle | null> {
  return typeof navigator.storage?.getDirectory === "function"
    ? navigator.storage.getDirectory()
    : Promise.resolve(null);
}

function fileKeys(root: FileSystemDirectoryHandle) {
  return (root as FileSystemDirectoryHandle & { keys(): AsyncIterable<string> }).keys();
}

async function inventory(): Promise<StorageInventory> {
  const databases: StorageDatabase[] = [];
  for (const info of await indexedDB.databases()) {
    if (info.name === undefined || info.version === undefined)
      throw new Error("An IndexedDB database could not be identified.");
    const definition = await openDatabase(info.name, (db) => {
      const names = Array.from(db.objectStoreNames);
      const transaction = names.length ? db.transaction(names, "readonly") : null;
      const stores = names.map((name) => {
        const store = transaction!.objectStore(name);
        const indexes = Array.from(store.indexNames, (indexName) => {
          const index = store.index(indexName);
          return {
            name: indexName,
            keyPath: index.keyPath,
            unique: index.unique,
            multiEntry: index.multiEntry,
          };
        });
        return { name, keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes };
      });
      return { name: db.name, version: db.version, stores };
    });
    databases.push(definition);
  }
  const root = await fileRoot();
  const files: string[] = [];
  if (root) for await (const name of fileKeys(root)) files.push(name);
  return {
    localStorage: Array.from({ length: localStorage.length }, (_, index) =>
      localStorage.key(index)!,
    )
      .sort()
      .map((key) => [key, localStorage.getItem(key)!]),
    databases: databases.sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    ),
    caches: typeof caches === "undefined" ? [] : (await caches.keys()).sort(),
    files: files.sort(),
  };
}

/** 检查 Electron IPC 可无损复制的 IndexedDB 值。Validates IndexedDB values for lossless Electron IPC transfer. */
function cloneBytes(value: unknown, seen: WeakSet<object>, depth = 0): number {
  if (depth > 256) throw new Error("An IndexedDB record is nested too deeply.");
  if (typeof value === "string") return 8 + value.length * 2;
  if (typeof value === "bigint") return 8 + value.toString().length;
  if (value === null || typeof value !== "object") return 8;
  if (seen.has(value)) return 8;
  seen.add(value);
  if (value instanceof ArrayBuffer) {
    if ("resizable" in value && value.resizable)
      throw new Error("A resizable IndexedDB buffer requires an extension-provided export.");
    return 16 + value.byteLength;
  }
  if (ArrayBuffer.isView(value)) return 16 + cloneBytes(value.buffer, seen, depth + 1);
  if (value instanceof Date) return 16;
  if (value instanceof RegExp) return 16 + value.source.length * 2;
  if (Object.getPrototypeOf(value) === Object.prototype || Array.isArray(value)) {
    return Object.keys(value).reduce(
      (bytes, key) =>
        bytes +
        key.length * 2 +
        cloneBytes((value as Record<string, unknown>)[key], seen, depth + 1),
      16,
    );
  }
  if (value instanceof Map || value instanceof Set) {
    let bytes = 16;
    for (const entry of value) bytes += cloneBytes(entry, seen, depth + 1);
    return bytes;
  }
  throw new Error("An IndexedDB value requires an extension-provided export.");
}

function readRows(database: IDBDatabase, storeName: string, after: IDBValidKey | undefined) {
  return new Promise<StorageRow[]>((resolve, reject) => {
    const cursor = database
      .transaction(storeName)
      .objectStore(storeName)
      .openCursor(after === undefined ? undefined : IDBKeyRange.lowerBound(after, true));
    const rows: StorageRow[] = [];
    let bytes = 0;
    cursor.onerror = () => reject(cursor.error);
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item) {
        resolve(rows);
        return;
      }
      try {
        const size = cloneBytes({ key: item.key, value: item.value }, new WeakSet());
        if (size > EXTENSION_STORAGE_BATCH_BYTES)
          throw new Error("An IndexedDB record exceeds the migration batch limit.");
        if (bytes + size > EXTENSION_STORAGE_BATCH_BYTES) {
          resolve(rows);
          return;
        }
        bytes += size;
        rows.push({ key: item.key, value: item.value });
        if (rows.length < EXTENSION_STORAGE_BATCH_SIZE) item.continue();
        else resolve(rows);
      } catch (error) {
        reject(error);
      }
    };
  });
}

async function writeRows(database: IDBDatabase, storeName: string, rows: StorageRow[]) {
  const transaction = database.transaction(storeName, "readwrite");
  const store = transaction.objectStore(storeName);
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB writes were aborted."));
    for (const row of rows) {
      const request = store.keyPath === null ? store.add(row.value, row.key) : store.add(row.value);
      request.onsuccess = () => {
        if (indexedDB.cmp(request.result, row.key) !== 0) transaction.abort();
      };
    }
  });
}

async function clear(all: boolean) {
  localStorage.clear();
  for (const { name } of await indexedDB.databases()) {
    if (name === undefined) throw new Error("An IndexedDB database could not be identified.");
    const request = indexedDB.deleteDatabase(name);
    request.onblocked = () => window.close();
    await requestResult(request);
  }
  if (!all) return;
  if (typeof caches !== "undefined") {
    for (const name of await caches.keys()) await caches.delete(name);
  }
  const root = await fileRoot();
  if (root)
    for await (const name of fileKeys(root)) await root.removeEntry(name, { recursive: true });
}

if (location.protocol === "agw-extension:" && location.pathname === EXTENSION_STORAGE_PAGE) {
  ipcRenderer.once(EXTENSION_STORAGE_PORT, (event) => {
    const port = event.ports[0];
    if (event.ports.length !== 1) return;
    const storagePort = Object.assign(port, { transfersSupported: false });
    new RpcEndpoint(storagePort as unknown as RpcPort, {
      async request(method, payload) {
        switch (method) {
          case "inventory":
            return inventory();
          case "read": {
            const { name, store, after } = payload as {
              name: string;
              store: string;
              after?: IDBValidKey;
            };
            return openDatabase(name, (database) => readRows(database, store, after));
          }
          case "clear":
            return clear(payload === true);
          case "initialize": {
            const { databases, localStorage: items } = payload as StorageInventory;
            for (const [key, value] of items) localStorage.setItem(key, value);
            for (const database of databases)
              await openDatabase(database.name, () => undefined, database);
            return null;
          }
          case "write": {
            const { name, store, rows } = payload as {
              name: string;
              store: string;
              rows: StorageRow[];
            };
            return openDatabase(name, (database) => writeRows(database, store, rows));
          }
          default:
            throw new Error("Unknown storage operation.");
        }
      },
    });
  });
} else if (process.isMainFrame && location.pathname === "/extension-container.html") {
  window.addEventListener(
    "DOMContentLoaded",
    () => {
      void (async () => {
        const url = (await ipcRenderer.invoke("agw:extension-storage-mount")) as string;
        const frame = document.createElement("iframe");
        frame.id = "extension-storage";
        frame.title = "Extension storage";
        frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
        document.body.append(frame);
        const token = webFrame.getFrameForSelector("#extension-storage")?.frameToken;
        if (!token) throw new Error("The storage iframe token is unavailable.");
        await ipcRenderer.invoke("agw:bind-extension-storage", token);
        frame.src = url;
      })().catch((error: unknown) =>
        console.error("The extension storage page did not mount.", error),
      );
    },
    { once: true },
  );
}
