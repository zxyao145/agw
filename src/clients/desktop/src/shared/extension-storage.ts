export const EXTENSION_STORAGE_PAGE = "/__agw/storage.html";
export const EXTENSION_STORAGE_PORT = "agw:extension-storage-port";
export const EXTENSION_STORAGE_BATCH_SIZE = 64;
export const EXTENSION_STORAGE_BATCH_BYTES = 16 * 1024 * 1024;

type StorageIndex = {
  name: string;
  keyPath: string | string[];
  unique: boolean;
  multiEntry: boolean;
};

export type StorageDatabase = {
  name: string;
  version: number;
  stores: Array<{
    name: string;
    keyPath: string | string[] | null;
    autoIncrement: boolean;
    indexes: StorageIndex[];
  }>;
};

export type StorageInventory = {
  localStorage: Array<[string, string]>;
  databases: StorageDatabase[];
  caches: string[];
  files: string[];
};

export type StorageRow = { key: IDBValidKey; value: unknown };
