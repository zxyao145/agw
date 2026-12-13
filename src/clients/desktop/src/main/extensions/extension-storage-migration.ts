import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { RpcEndpoint } from "@agw/extension-sdk";
import { z } from "zod";
import type { StorageInventory, StorageRow } from "../../shared/extension-storage";
import { writeJsonFile } from "../settings/json-file";
import { isExtensionInstanceId } from "./extension-instance";
import type { ExtensionStorageDocuments, StorageArea } from "./extension-storage-documents";

const version = z.object({
  area: z.enum(["legacy", "workbench"]),
  version: z.string().nullable(),
  releaseHash: z.string().nullable(),
});
const journalSchema = z.discriminatedUnion("phase", [
  z.object({
    phase: z.literal("copying"),
    source: version,
    target: version,
  }),
  z.object({
    phase: z.literal("complete"),
    current: version,
    retainedDigest: z.string(),
    verifiedDigest: z.string(),
  }),
  z.object({ phase: z.literal("deleting") }),
]);
type Journal = z.infer<typeof journalSchema>;

function storageRequest<T>(port: RpcEndpoint, method: string, data?: unknown) {
  return port
    .request<T>(method, data ?? null, { signal: AbortSignal.timeout(15_000) })
    .catch((cause: unknown) => {
      throw new Error(`Extension storage operation "${method}" failed.`, { cause });
    });
}

function empty(data: StorageInventory): boolean {
  return (
    data.localStorage.length + data.databases.length + data.caches.length + data.files.length === 0
  );
}

async function visitRows(
  port: RpcEndpoint,
  inventory: StorageInventory,
  visit: (name: string, store: string, rows: StorageRow[]) => Promise<void> | void,
) {
  for (const database of inventory.databases) {
    for (const store of database.stores) {
      let after: IDBValidKey | undefined;
      for (;;) {
        const rows = await storageRequest<StorageRow[]>(port, "read", {
          name: database.name,
          store: store.name,
          after,
        });
        if (rows.length === 0) break;
        await visit(database.name, store.name, rows);
        after = rows.at(-1)!.key;
      }
    }
  }
}

type StorageEncoding = string | number | boolean | null | StorageEncoding[];

/** V8 可用不同字节表示同一个值。Fingerprint structured clone values independently of their V8 representation. */
function encodeStorage(value: unknown, seen = new Map<object, number>()): StorageEncoding {
  const encode = (item: unknown) => encodeStorage(item, seen);
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return ["number", Object.is(value, -0) ? "-0" : String(value)];
  if (typeof value === "bigint") return ["bigint", String(value)];
  if (value === undefined) return ["undefined"];
  if (typeof value !== "object")
    throw new Error("An IndexedDB value requires an extension-provided export.");

  const reference = seen.get(value);
  if (reference !== undefined) return ["reference", reference];
  seen.set(value, seen.size);
  if (value instanceof ArrayBuffer) return ["buffer", Buffer.from(value).toString("base64")];
  if (ArrayBuffer.isView(value))
    return [
      "view",
      value.constructor.name,
      value.byteOffset,
      value.byteLength,
      encode(value.buffer),
    ];
  if (value instanceof Date) return ["date", encode(value.getTime())];
  if (value instanceof RegExp) return ["pattern", value.source, value.flags];
  if (value instanceof Map)
    return ["map", Array.from(value, ([key, item]) => [encode(key), encode(item)])];
  if (value instanceof Set) return ["set", Array.from(value, encode)];
  if (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value).map(([key, item]) => [key, encode(item)]);
    return Array.isArray(value) ? ["array", value.length, entries] : ["object", entries];
  }
  throw new Error("An IndexedDB value requires an extension-provided export.");
}

async function inspect(port: RpcEndpoint) {
  const inventory = await storageRequest<StorageInventory>(port, "inventory");
  if (
    inventory.caches.length ||
    inventory.files.length ||
    inventory.databases.some((db) => db.stores.some((store) => store.autoIncrement))
  )
    throw new Error("Extension storage contains data that requires an extension-provided export.");
  const digest = createHash("sha256").update(JSON.stringify(encodeStorage(inventory)));
  await visitRows(port, inventory, (name, store, rows) => {
    for (const row of rows) digest.update(JSON.stringify(encodeStorage([name, store, row])));
  });
  return { inventory, digest: digest.digest("hex") };
}

/** 迁移记录保存在实例数据目录之外。Keeps the migration journal outside the extension's writable directory. */
export class ExtensionStorageMigration {
  public constructor(
    private readonly directory: string,
    private readonly pages: ExtensionStorageDocuments,
  ) {}

  public async prepare(
    instanceId: string,
    area: StorageArea,
    packageVersion: string,
    releaseHash: string | null,
    previousVersion: string | null,
  ): Promise<void> {
    const file = this.path(instanceId);
    const journal = await this.read(file);
    if (journal?.phase === "deleting")
      throw new Error("Extension storage deletion must finish before activation.");
    const source =
      journal?.phase === "copying"
        ? journal.source
        : journal?.phase === "complete"
          ? journal.current
          : { area: "legacy" as const, version: previousVersion, releaseHash: null };
    const target = { area, version: packageVersion, releaseHash };
    if (source.area === area) {
      if (
        journal?.phase === "complete" &&
        (source.version !== packageVersion || source.releaseHash !== releaseHash)
      )
        await writeJsonFile(file, { ...journal, current: target });
      return;
    }

    const expected = await this.pages.use(instanceId, source.area, async (sourcePort) => {
      const original = await inspect(sourcePort);
      await this.pages.use(instanceId, area, async (targetPort) => {
        if (journal?.phase !== "copying") {
          const existing = await inspect(targetPort);
          if (
            !empty(existing.inventory) &&
            (journal?.phase !== "complete" || existing.digest !== journal.retainedDigest)
          )
            throw new Error("The destination contains extension data outside this migration.");
        }
        await writeJsonFile(file, { phase: "copying", source, target } satisfies Journal);
        await storageRequest(targetPort, "clear", false);
        await storageRequest(targetPort, "initialize", original.inventory);
        await visitRows(sourcePort, original.inventory, (name, store, rows) =>
          storageRequest<void>(targetPort, "write", { name, store, rows }),
        );
      });
      return original.digest;
    });
    const verified = await this.pages.use(instanceId, area, inspect);
    if (verified.digest !== expected)
      throw new Error("The copied extension storage failed verification.");
    await writeJsonFile(file, {
      phase: "complete",
      current: target,
      retainedDigest: expected,
      verifiedDigest: verified.digest,
    } satisfies Journal);
  }

  public async clearWorkbench(instanceId: string): Promise<void> {
    const file = this.path(instanceId);
    await writeJsonFile(file, { phase: "deleting" } satisfies Journal);
    await this.pages.use(instanceId, "workbench", (port) => storageRequest(port, "clear", true));
    const verified = await this.pages.use(instanceId, "workbench", (port) =>
      storageRequest<StorageInventory>(port, "inventory"),
    );
    if (!empty(verified)) throw new Error("The extension's workbench storage is still in use.");
  }

  public finishDeletion(instanceId: string): Promise<void> {
    return rm(this.path(instanceId), { force: true });
  }

  private path(instanceId: string): string {
    if (!isExtensionInstanceId(instanceId)) throw new Error("Invalid extension instance id.");
    return join(this.directory, `${instanceId}.json`);
  }

  private async read(file: string): Promise<Journal | undefined> {
    try {
      return journalSchema.parse(JSON.parse(await readFile(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
}
