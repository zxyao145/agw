import { createExtensionError, type RpcMessage, type RpcPort } from "@agw/extension-sdk";

export const MAX_EXTENSION_RPC_CONTROL_BYTES = 128 * 1024;
export const MAX_EXTENSION_WORKSPACE_PARAMS_BYTES = 64 * 1024;
export const MAX_EXTENSION_RPC_DEPTH = 64;
export const MAX_EXTENSION_RPC_NODES = 4_096;
export const MAX_EXTENSION_RPC_BULK_CHUNK_BYTES = 256 * 1024;
export const MAX_EXTENSION_RPC_PENDING_MESSAGES = 128;
export const MAX_EXTENSION_RPC_BULK_BYTES = 224 * 1024 * 1024;
export const MAX_TRUSTED_EXTENSION_RPC_BULK_BYTES = 512 * 1024 * 1024;
export const MAX_EXTENSION_RPC_RUNNING = 64;
export const MAX_EXTENSION_RPC_WAITING = 128;
export const MAX_EXTENSION_RPC_RUNNING_PER_INSTANCE = 8;
export const MAX_EXTENSION_RPC_WAITING_PER_INSTANCE = 16;
export const EXTENSION_RPC_RATE_PER_SECOND = 32;
export const EXTENSION_RPC_RATE_BURST = 32;

const BULK_THRESHOLD_BYTES = 64 * 1024;
const TRANSPORT_ID = "agw-extension-rpc";
const TRANSPORT_VERSION = 1;
const CONTROL_FRAME_OVERHEAD_BYTES = 96;

type PathPart = string | number;
type BulkKind = "bytes" | "text";

type BulkDescriptor = {
  kind: BulkKind;
  byteLength: number;
  chunkCount: number;
  path: PathPart[];
};

export type ExtensionRpcBulkTransfer = BulkDescriptor & {
  value: Uint8Array | string;
};

export type PreparedExtensionRpcMessage = {
  message: RpcMessage;
  transfers: ExtensionRpcBulkTransfer[];
  controlBytes: number;
};

export interface ExtensionNativePort {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "close", listener: () => void): void;
  start(): void;
  close(): void;
}

export type ExtensionRpcPortOptions = {
  onClose?: (error: Error | null) => void;
  maxBulkBytes?: number;
  maxIncomingBulkBytes?: number;
  bulkBudget?: ExtensionRpcBulkBudget;
};

type RpcControlFrame = {
  transport: typeof TRANSPORT_ID;
  version: typeof TRANSPORT_VERSION;
  kind: "control";
  sequence: number;
  message: RpcMessage;
  transfers: BulkDescriptor[];
};

type RpcChunkFrame = {
  transport: typeof TRANSPORT_ID;
  version: typeof TRANSPORT_VERSION;
  kind: "chunk";
  sequence: number;
  transferIndex: number;
  chunkIndex: number;
  final: boolean;
  data: Uint8Array;
};

type RpcAckFrame = {
  transport: typeof TRANSPORT_ID;
  version: typeof TRANSPORT_VERSION;
  kind: "ack";
  sequence: number;
  transferIndex: number;
  chunkIndex: number;
};

function invalidRpcMessage(): Error {
  return createExtensionError("ERR_INVALID_ARGUMENT", "The extension RPC message is invalid.");
}

function normalizeValidationError(error: unknown): Error {
  if (
    error instanceof Error &&
    (error as Error & { code?: unknown }).code === "ERR_INVALID_ARGUMENT"
  )
    return error;
  return invalidRpcMessage();
}

function extensionBusy(): Error {
  return createExtensionError("ERR_EXTENSION_BUSY", "The extension request queue is full.");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownDataValue(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) throw invalidRpcMessage();
  return descriptor.value;
}

function assertExactFields(value: object, fields: readonly string[]): void {
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== fields.length ||
    keys.some((key) => typeof key !== "string" || !fields.includes(key))
  )
    throw invalidRpcMessage();
  for (const key of fields) ownDataValue(value, key);
}

function assertErrorData(value: unknown): void {
  if (!isPlainObject(value)) throw invalidRpcMessage();
  assertExactFields(value, ["name", "message", "code", "syscall", "path"]);
  if (
    typeof ownDataValue(value, "name") !== "string" ||
    typeof ownDataValue(value, "message") !== "string" ||
    !nullableString(ownDataValue(value, "code")) ||
    !nullableString(ownDataValue(value, "syscall")) ||
    !nullableString(ownDataValue(value, "path"))
  )
    throw invalidRpcMessage();
}

function nullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function assertRpcMessageShape(value: unknown): asserts value is RpcMessage {
  if (!isPlainObject(value)) throw invalidRpcMessage();
  const kind = ownDataValue(value, "kind");
  switch (kind) {
    case "request": {
      assertExactFields(value, ["kind", "id", "method", "params"]);
      if (
        !positiveSafeInteger(ownDataValue(value, "id")) ||
        typeof ownDataValue(value, "method") !== "string"
      )
        throw invalidRpcMessage();
      if (ownDataValue(value, "method") === "workspace.openMainView") workspaceParams(value);
      return;
    }
    case "response": {
      const ok = ownDataValue(value, "ok");
      if (ok === true) {
        assertExactFields(value, ["kind", "id", "ok", "value"]);
      } else if (ok === false) {
        assertExactFields(value, ["kind", "id", "ok", "error"]);
        assertErrorData(ownDataValue(value, "error"));
      } else {
        throw invalidRpcMessage();
      }
      if (!positiveSafeInteger(ownDataValue(value, "id"))) throw invalidRpcMessage();
      return;
    }
    case "event":
      assertExactFields(value, ["kind", "name", "data"]);
      if (typeof ownDataValue(value, "name") !== "string") throw invalidRpcMessage();
      return;
    case "cancel":
      assertExactFields(value, ["kind", "id"]);
      if (!positiveSafeInteger(ownDataValue(value, "id"))) throw invalidRpcMessage();
      return;
    case "ping":
    case "pong":
      assertExactFields(value, ["kind", "seq"]);
      if (!nonNegativeSafeInteger(ownDataValue(value, "seq"))) throw invalidRpcMessage();
      return;
    default:
      throw invalidRpcMessage();
  }
}

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function workspaceParams(message: Record<string, unknown>): unknown {
  const params = ownDataValue(message, "params");
  if (!isPlainObject(params)) throw invalidRpcMessage();
  const value = ownDataValue(params, "params");
  if (value === undefined) throw invalidRpcMessage();
  return value;
}

function jsonStringByteLength(value: string, limit: number): number {
  let size = 2;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) size += 2;
    else if (code <= 0x1f)
      size += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        size += 4;
        index++;
      } else size += 6;
    } else if (code >= 0xdc00 && code <= 0xdfff) size += 6;
    else if (code <= 0x7f) size++;
    else if (code <= 0x7ff) size += 2;
    else size += 3;
    if (size > limit) return size;
  }
  return size;
}

function arrayIndex(key: string, length: number): number | null {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < length && String(index) === key
    ? index
    : null;
}

type Ancestor = { value: object; parent: Ancestor | null };

type ScanTask = {
  source: Record<string, unknown> | unknown[];
  target: Record<string, unknown> | unknown[] | null;
  keys: string[];
  path: PathPart[];
  depth: number;
  workspaceJson: boolean;
  workspaceDepth: number;
  ancestors: Ancestor;
};

type ScanResult = {
  message: RpcMessage;
  transfers: ExtensionRpcBulkTransfer[];
  controlBytes: number;
};

function scanRpcMessage(
  value: unknown,
  copy: boolean,
  extractBulk: boolean,
  maxBulkBytes = MAX_EXTENSION_RPC_BULK_BYTES,
): ScanResult {
  assertRpcMessageShape(value);
  const workspaceValue =
    value.kind === "request" && value.method === "workspace.openMainView"
      ? workspaceParams(value)
      : undefined;
  const stack: ScanTask[] = [];
  const transfers: ExtensionRpcBulkTransfer[] = [];
  let nodes = 0;
  let workspaceNodes = 0;
  let workspaceBytes = 0;
  let controlBytes = CONTROL_FRAME_OVERHEAD_BYTES;
  let bulkBytes = 0;

  const addControlBytes = (count: number) => {
    controlBytes += count;
    if (controlBytes > MAX_EXTENSION_RPC_CONTROL_BYTES) throw invalidRpcMessage();
  };
  const addWorkspaceBytes = (count: number) => {
    workspaceBytes += count;
    if (workspaceBytes > MAX_EXTENSION_WORKSPACE_PARAMS_BYTES) throw invalidRpcMessage();
  };
  const addBulkBytes = (count: number) => {
    bulkBytes += count;
    if (bulkBytes > maxBulkBytes) throw invalidRpcMessage();
  };
  const isWorkspacePath = (path: PathPart[]) =>
    workspaceValue !== undefined &&
    path.length >= 2 &&
    path[0] === "params" &&
    path[1] === "params";

  const convert = (
    current: unknown,
    path: PathPart[],
    depth: number,
    workspaceJson: boolean,
    workspaceDepth: number,
    ancestors: Ancestor | null,
  ): unknown => {
    nodes++;
    if (nodes > MAX_EXTENSION_RPC_NODES || depth > MAX_EXTENSION_RPC_DEPTH)
      throw invalidRpcMessage();
    if (workspaceJson) {
      workspaceNodes++;
      if (workspaceNodes > MAX_EXTENSION_RPC_NODES || workspaceDepth > MAX_EXTENSION_RPC_DEPTH)
        throw invalidRpcMessage();
    }

    if (current === null) {
      addControlBytes(4);
      if (workspaceJson) addWorkspaceBytes(4);
      return null;
    }
    if (typeof current === "undefined") {
      if (workspaceJson) throw invalidRpcMessage();
      addControlBytes(4);
      return undefined;
    }
    if (typeof current === "boolean") {
      const size = current ? 4 : 5;
      addControlBytes(size);
      if (workspaceJson) addWorkspaceBytes(size);
      return current;
    }
    if (typeof current === "number") {
      if (!Number.isFinite(current)) {
        if (workspaceJson) throw invalidRpcMessage();
        addControlBytes(8);
        return current;
      }
      const size = String(current).length;
      addControlBytes(size);
      if (workspaceJson) addWorkspaceBytes(size);
      return current;
    }
    if (typeof current === "string") {
      const threshold = workspaceJson
        ? MAX_EXTENSION_WORKSPACE_PARAMS_BYTES
        : extractBulk
          ? BULK_THRESHOLD_BYTES
          : MAX_EXTENSION_RPC_CONTROL_BYTES - controlBytes;
      const encodedSize = jsonStringByteLength(current, threshold + 1);
      if (workspaceJson) {
        addWorkspaceBytes(encodedSize);
        addControlBytes(encodedSize);
        return current;
      }
      // 一个 extension 的多份样式表可能合计超过控制消息上限。仅在宿主内部通道单独传输这些文本。
      // Multiple stylesheets can exceed one control frame. Transfer them separately on the internal host port.
      const themeCss =
        maxBulkBytes === MAX_TRUSTED_EXTENSION_RPC_BULK_BYTES &&
        path.at(-3) === "themes" &&
        path.at(-1) === "css" &&
        current.length > 0;
      if (extractBulk && (encodedSize > BULK_THRESHOLD_BYTES || themeCss)) {
        const byteLength = current.length * 2;
        addBulkBytes(byteLength);
        addControlBytes(4 + bulkDescriptorSize(path, byteLength));
        transfers.push({
          kind: "text",
          byteLength,
          chunkCount: Math.ceil(byteLength / MAX_EXTENSION_RPC_BULK_CHUNK_BYTES),
          path: [...path],
          value: current,
        });
        return null;
      }
      addControlBytes(encodedSize);
      return current;
    }
    if (typeof current !== "object") throw invalidRpcMessage();
    if (current instanceof Uint8Array) {
      if (workspaceJson) throw invalidRpcMessage();
      if (extractBulk && current.byteLength > BULK_THRESHOLD_BYTES) {
        addBulkBytes(current.byteLength);
        addControlBytes(4 + bulkDescriptorSize(path, current.byteLength));
        transfers.push({
          kind: "bytes",
          byteLength: current.byteLength,
          chunkCount: Math.ceil(current.byteLength / MAX_EXTENSION_RPC_BULK_CHUNK_BYTES),
          path: [...path],
          value: current,
        });
        return null;
      }
      addControlBytes(current.byteLength + 8);
      return copy ? Uint8Array.from(current) : current;
    }

    for (let ancestor = ancestors; ancestor !== null; ancestor = ancestor.parent) {
      if (ancestor.value === current) throw invalidRpcMessage();
    }
    const lineage = { value: current, parent: ancestors };
    if (Object.getOwnPropertySymbols(current).length) throw invalidRpcMessage();
    const array = Array.isArray(current);
    if (!array && !isPlainObject(current)) throw invalidRpcMessage();
    const keys = Object.keys(current);
    if (nodes + keys.length > MAX_EXTENSION_RPC_NODES) throw invalidRpcMessage();
    let target: Record<string, unknown> | unknown[] | null = null;
    if (copy) {
      if (array) {
        target = [];
        target.length = (current as unknown[]).length;
      } else {
        target = Object.create(Object.getPrototypeOf(current));
      }
    }
    const childKeys = keys;
    if (array) {
      const length = (current as unknown[]).length;
      if (
        length > MAX_EXTENSION_RPC_NODES ||
        childKeys.some((key) => arrayIndex(key, length) === null)
      )
        throw invalidRpcMessage();
      if (workspaceJson && childKeys.length !== length) throw invalidRpcMessage();
      addControlBytes(2 + Math.max(0, length - 1) + (length - childKeys.length) * 4);
      if (workspaceJson) addWorkspaceBytes(2 + Math.max(0, length - 1));
      stack.push({
        source: current as unknown[],
        target,
        keys: Array.from({ length }, (_, index) => String(index)),
        path,
        depth,
        workspaceJson,
        workspaceDepth,
        ancestors: lineage,
      });
    } else {
      addControlBytes(2);
      if (workspaceJson) addWorkspaceBytes(2);
      stack.push({
        source: current as Record<string, unknown>,
        target,
        keys: childKeys,
        path,
        depth,
        workspaceJson,
        workspaceDepth,
        ancestors: lineage,
      });
    }
    return target;
  };

  const root = convert(value, [], 0, false, 0, null);
  while (stack.length > 0) {
    const task = stack.pop()!;
    if (Array.isArray(task.source)) {
      for (let index = 0; index < task.source.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(task.source, String(index));
        if (!descriptor) {
          if (task.workspaceJson) throw invalidRpcMessage();
          continue;
        }
        if (!("value" in descriptor) || !descriptor.enumerable) throw invalidRpcMessage();
        const path = [...task.path, index];
        const workspaceJson = task.workspaceJson || isWorkspacePath(path);
        const child = convert(
          descriptor.value,
          path,
          task.depth + 1,
          workspaceJson,
          workspaceJson ? (task.workspaceJson ? task.workspaceDepth + 1 : 0) : 0,
          task.ancestors,
        );
        if (task.target) (task.target as unknown[])[index] = child;
      }
      continue;
    }
    const target = task.target as Record<string, unknown> | null;
    for (let index = 0; index < task.keys.length; index++) {
      const key = task.keys[index]!;
      const descriptor = Object.getOwnPropertyDescriptor(task.source, key);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable)
        throw invalidRpcMessage();
      if (index > 0) {
        addControlBytes(1);
        if (task.workspaceJson) addWorkspaceBytes(1);
      }
      const keyBytes = jsonStringByteLength(key, MAX_EXTENSION_RPC_CONTROL_BYTES);
      addControlBytes(keyBytes + 1);
      if (task.workspaceJson) addWorkspaceBytes(keyBytes + 1);
      const path = [...task.path, key];
      const workspaceJson = task.workspaceJson || isWorkspacePath(path);
      const child = convert(
        descriptor.value,
        path,
        task.depth + 1,
        workspaceJson,
        workspaceJson ? (task.workspaceJson ? task.workspaceDepth + 1 : 0) : 0,
        task.ancestors,
      );
      if (target)
        Object.defineProperty(target, key, {
          value: child,
          enumerable: true,
          configurable: true,
          writable: true,
        });
    }
  }

  return { message: root as RpcMessage, transfers, controlBytes };
}

function bulkDescriptorSize(path: PathPart[], byteLength: number): number {
  let size = 64 + String(byteLength).length;
  for (const part of path)
    size +=
      typeof part === "string"
        ? jsonStringByteLength(part, MAX_EXTENSION_RPC_CONTROL_BYTES) + 1
        : 8;
  return size;
}

export function prepareExtensionRpcMessage(
  value: unknown,
  maxBulkBytes = MAX_EXTENSION_RPC_BULK_BYTES,
): PreparedExtensionRpcMessage {
  try {
    const result = scanRpcMessage(value, true, true, maxBulkBytes);
    return {
      message: result.message,
      transfers: result.transfers,
      controlBytes: result.controlBytes,
    };
  } catch (error) {
    throw normalizeValidationError(error);
  }
}

export function validateExtensionRpcMessage(
  value: unknown,
  maxBulkBytes = MAX_EXTENSION_RPC_BULK_BYTES,
): asserts value is RpcMessage {
  try {
    scanRpcMessage(value, false, true, maxBulkBytes);
  } catch (error) {
    throw normalizeValidationError(error);
  }
}

type InboundTransfer = {
  descriptor: BulkDescriptor;
  nextChunk: number;
  offset: number;
  bytes: Uint8Array | null;
  value?: Uint8Array | string;
};

type OutboundMessage = {
  frame: RpcControlFrame;
  transfers: ExtensionRpcBulkTransfer[];
  bytes: number;
  releaseBudget(): void;
};

type PendingAck = {
  sequence: number;
  transferIndex: number;
  chunkIndex: number;
  resolve(): void;
  reject(error: Error): void;
};

export class ExtensionRpcBulkBudget {
  private reserved = 0;

  public constructor(private readonly limit = MAX_TRUSTED_EXTENSION_RPC_BULK_BYTES) {
    if (!nonNegativeSafeInteger(limit)) throw invalidRpcMessage();
  }

  public get reservedBytes(): number {
    return this.reserved;
  }

  public reserve(byteLength: number): () => void {
    if (!nonNegativeSafeInteger(byteLength)) throw invalidRpcMessage();
    if (byteLength > this.limit - this.reserved) throw extensionBusy();
    this.reserved += byteLength;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.reserved -= byteLength;
    };
  }
}

function frameRecord(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!isPlainObject(value)) throw invalidRpcMessage();
  assertExactFields(value, fields);
  if (
    ownDataValue(value, "transport") !== TRANSPORT_ID ||
    ownDataValue(value, "version") !== TRANSPORT_VERSION
  )
    throw invalidRpcMessage();
  return value;
}

function descriptorPathValue(message: RpcMessage, path: PathPart[]): unknown {
  let current: unknown = message;
  for (const part of path) {
    if (Array.isArray(current) && typeof part === "number") {
      const descriptor = Object.getOwnPropertyDescriptor(current, String(part));
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable)
        throw invalidRpcMessage();
      current = descriptor.value;
    } else if (isPlainObject(current) && typeof part === "string") {
      current = ownDataValue(current, part);
    } else {
      throw invalidRpcMessage();
    }
  }
  return current;
}

function isWorkspaceTransfer(message: RpcMessage, path: PathPart[]): boolean {
  return (
    message.kind === "request" &&
    message.method === "workspace.openMainView" &&
    path.length >= 2 &&
    path[0] === "params" &&
    path[1] === "params"
  );
}

function validateControlFrame(value: unknown, maxBulkBytes: number): RpcControlFrame {
  const record = frameRecord(value, [
    "transport",
    "version",
    "kind",
    "sequence",
    "message",
    "transfers",
  ]);
  if (ownDataValue(record, "kind") !== "control") throw invalidRpcMessage();
  const sequence = ownDataValue(record, "sequence");
  if (!positiveSafeInteger(sequence)) throw invalidRpcMessage();
  const message = ownDataValue(record, "message");
  const transfers = ownDataValue(record, "transfers");
  if (!Array.isArray(transfers) || transfers.length > MAX_EXTENSION_RPC_NODES)
    throw invalidRpcMessage();
  const scanned = scanRpcMessage(message, false, false);
  let size = scanned.controlBytes;
  let bulkBytes = 0;
  const paths = new Set<string>();
  for (let index = 0; index < transfers.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(transfers, String(index));
    if (
      !descriptor ||
      !("value" in descriptor) ||
      !descriptor.enumerable ||
      !isPlainObject(descriptor.value)
    )
      throw invalidRpcMessage();
    const item = descriptor.value;
    assertExactFields(item, ["kind", "byteLength", "chunkCount", "path"]);
    const kind = ownDataValue(item, "kind");
    const byteLength = ownDataValue(item, "byteLength");
    const chunkCount = ownDataValue(item, "chunkCount");
    const path = ownDataValue(item, "path");
    if (
      (kind !== "text" && kind !== "bytes") ||
      !positiveSafeInteger(byteLength) ||
      !positiveSafeInteger(chunkCount) ||
      chunkCount !== Math.ceil(byteLength / MAX_EXTENSION_RPC_BULK_CHUNK_BYTES) ||
      (kind === "text" && byteLength % 2 !== 0) ||
      !Array.isArray(path) ||
      path.length === 0 ||
      path.length > MAX_EXTENSION_RPC_DEPTH
    )
      throw invalidRpcMessage();
    const normalizedPath: PathPart[] = [];
    for (let partIndex = 0; partIndex < path.length; partIndex++) {
      const partDescriptor = Object.getOwnPropertyDescriptor(path, String(partIndex));
      if (!partDescriptor || !("value" in partDescriptor) || !partDescriptor.enumerable)
        throw invalidRpcMessage();
      const part = partDescriptor.value;
      if (typeof part !== "string" && !nonNegativeSafeInteger(part)) throw invalidRpcMessage();
      normalizedPath.push(part);
    }
    if (
      isWorkspaceTransfer(message as RpcMessage, normalizedPath) ||
      descriptorPathValue(message as RpcMessage, normalizedPath) !== null
    )
      throw invalidRpcMessage();
    const pathKey = JSON.stringify(normalizedPath);
    if (paths.has(pathKey)) throw invalidRpcMessage();
    paths.add(pathKey);
    bulkBytes += byteLength;
    if (bulkBytes > maxBulkBytes) throw invalidRpcMessage();
    size += bulkDescriptorSize(normalizedPath, byteLength);
    if (size > MAX_EXTENSION_RPC_CONTROL_BYTES) throw invalidRpcMessage();
  }
  return value as RpcControlFrame;
}

function validateChunkFrame(value: unknown): RpcChunkFrame {
  const record = frameRecord(value, [
    "transport",
    "version",
    "kind",
    "sequence",
    "transferIndex",
    "chunkIndex",
    "final",
    "data",
  ]);
  const sequence = ownDataValue(record, "sequence");
  const transferIndex = ownDataValue(record, "transferIndex");
  const chunkIndex = ownDataValue(record, "chunkIndex");
  const final = ownDataValue(record, "final");
  const data = ownDataValue(record, "data");
  if (
    ownDataValue(record, "kind") !== "chunk" ||
    !positiveSafeInteger(sequence) ||
    !nonNegativeSafeInteger(transferIndex) ||
    !nonNegativeSafeInteger(chunkIndex) ||
    typeof final !== "boolean" ||
    !(data instanceof Uint8Array) ||
    data.byteLength === 0 ||
    data.byteLength > MAX_EXTENSION_RPC_BULK_CHUNK_BYTES ||
    data.byteOffset !== 0 ||
    data.buffer.byteLength !== data.byteLength
  )
    throw invalidRpcMessage();
  return value as RpcChunkFrame;
}

function validateAckFrame(value: unknown): RpcAckFrame {
  const record = frameRecord(value, [
    "transport",
    "version",
    "kind",
    "sequence",
    "transferIndex",
    "chunkIndex",
  ]);
  const sequence = ownDataValue(record, "sequence");
  const transferIndex = ownDataValue(record, "transferIndex");
  const chunkIndex = ownDataValue(record, "chunkIndex");
  if (
    ownDataValue(record, "kind") !== "ack" ||
    !positiveSafeInteger(sequence) ||
    (transferIndex !== -1 && !nonNegativeSafeInteger(transferIndex)) ||
    !nonNegativeSafeInteger(chunkIndex)
  )
    throw invalidRpcMessage();
  return value as RpcAckFrame;
}

function nextStringChunk(value: string, offset: number): { data: Uint8Array; nextOffset: number } {
  const end = Math.min(offset + MAX_EXTENSION_RPC_BULK_CHUNK_BYTES / 2, value.length);
  const data = new Uint8Array((end - offset) * 2);
  for (let index = offset; index < end; index++) {
    const code = value.charCodeAt(index);
    const target = (index - offset) * 2;
    data[target] = code & 0xff;
    data[target + 1] = code >>> 8;
  }
  if (data.byteLength === 0 || data.byteLength > MAX_EXTENSION_RPC_BULK_CHUNK_BYTES)
    throw invalidRpcMessage();
  return { data, nextOffset: end };
}

function* transferChunks(transfer: ExtensionRpcBulkTransfer): Generator<Uint8Array> {
  if (transfer.kind === "bytes") {
    const value = transfer.value as Uint8Array;
    for (let offset = 0; offset < value.byteLength; offset += MAX_EXTENSION_RPC_BULK_CHUNK_BYTES) {
      yield Uint8Array.from(
        value.subarray(
          offset,
          Math.min(offset + MAX_EXTENSION_RPC_BULK_CHUNK_BYTES, value.byteLength),
        ),
      );
    }
    return;
  }
  const value = transfer.value as string;
  for (let offset = 0; offset < value.length;) {
    const chunk = nextStringChunk(value, offset);
    yield chunk.data;
    offset = chunk.nextOffset;
  }
}

function decodeStringTransfer(value: Uint8Array): string {
  if (value.byteLength % 2 !== 0) throw invalidRpcMessage();
  const parts: string[] = [];
  const chunkUnits = 8_192;
  for (let offset = 0; offset < value.byteLength / 2; offset += chunkUnits) {
    const end = Math.min(offset + chunkUnits, value.byteLength / 2);
    const units: number[] = [];
    for (let index = offset; index < end; index++) {
      units.push(value[index * 2]! | (value[index * 2 + 1]! << 8));
    }
    parts.push(String.fromCharCode(...units));
  }
  return parts.join("");
}

function applyTransferValue(
  message: RpcMessage,
  path: PathPart[],
  value: Uint8Array | string,
): void {
  let current: unknown = message;
  for (let index = 0; index < path.length - 1; index++) {
    current = descriptorPathValue(message, path.slice(0, index + 1));
  }
  const last = path[path.length - 1]!;
  if (Array.isArray(current) && typeof last === "number") {
    Object.defineProperty(current, String(last), {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  if (isPlainObject(current) && typeof last === "string") {
    Object.defineProperty(current, last, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  throw invalidRpcMessage();
}

class ExtensionRpcPortAdapter implements RpcPort {
  public readonly transfersSupported = false;
  private readonly listeners = new Set<(event: { data: unknown }) => void>();
  private readonly outgoing: OutboundMessage[] = [];
  private readonly listener = (event: { data: unknown }) => this.receive(event.data);
  private readonly closeListener = () =>
    this.closeWithError(createExtensionError("ERR_CONNECTION_CLOSED", "The connection is closed."));
  private outgoingCount = 0;
  private outgoingBytes = 0;
  private nextSequence = 1;
  private lastIncomingSequence = 0;
  private started = false;
  private closed = false;
  private flushing = false;
  private pendingAck: PendingAck | null = null;
  private inbound: {
    frame: RpcControlFrame;
    transfers: InboundTransfer[];
    releaseBudget(): void;
  } | null = null;
  private activeOutbound: OutboundMessage | null = null;

  public constructor(
    private readonly port: ExtensionNativePort,
    private readonly options: ExtensionRpcPortOptions,
  ) {
    port.addEventListener("message", this.listener);
    port.addEventListener("close", this.closeListener);
  }

  public postMessage(message: unknown, _transfer: never[] = []): void {
    if (this.closed)
      throw createExtensionError("ERR_CONNECTION_CLOSED", "The connection is closed.");
    if (this.outgoingCount >= MAX_EXTENSION_RPC_PENDING_MESSAGES) throw extensionBusy();
    if (!Number.isSafeInteger(this.nextSequence)) throw invalidRpcMessage();
    const prepared = prepareExtensionRpcMessage(message, this.maxBulkBytes);
    const bytes =
      prepared.controlBytes +
      prepared.transfers.reduce((count, transfer) => count + transfer.byteLength, 0);
    if (this.outgoingBytes + bytes > 2 * this.maxBulkBytes + 4 * MAX_EXTENSION_RPC_CONTROL_BYTES)
      throw extensionBusy();
    const bulkBytes = prepared.transfers.reduce(
      (count, transfer) => count + transfer.byteLength,
      0,
    );
    const releaseBudget = this.options.bulkBudget?.reserve(bulkBytes) ?? (() => undefined);
    const sequence = this.nextSequence++;
    try {
      const frame: RpcControlFrame = {
        transport: TRANSPORT_ID,
        version: TRANSPORT_VERSION,
        kind: "control",
        sequence,
        message: prepared.message,
        transfers: prepared.transfers.map(({ kind, byteLength, chunkCount, path }) => ({
          kind,
          byteLength,
          chunkCount,
          path,
        })),
      };
      this.outgoing.push({ frame, transfers: prepared.transfers, bytes, releaseBudget });
      this.outgoingBytes += bytes;
      this.outgoingCount++;
      this.flush();
    } catch (error) {
      releaseBudget();
      throw error;
    }
  }

  public addEventListener(_type: "message", listener: (event: { data: unknown }) => void): void {
    this.listeners.add(listener);
  }

  public removeEventListener(_type: "message", listener: (event: { data: unknown }) => void): void {
    this.listeners.delete(listener);
  }

  public start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.port.start();
    this.flush();
  }

  public close(): void {
    this.closeWithError(null);
  }

  private closeWithError(error: Error | null): void {
    if (this.closed) return;
    this.closed = true;
    this.port.removeEventListener("message", this.listener);
    this.port.removeEventListener("close", this.closeListener);
    this.listeners.clear();
    for (const outbound of this.outgoing) outbound.releaseBudget();
    this.activeOutbound?.releaseBudget();
    this.activeOutbound = null;
    this.outgoing.length = 0;
    this.outgoingCount = 0;
    this.outgoingBytes = 0;
    this.pendingAck?.reject(
      error ?? createExtensionError("ERR_CONNECTION_CLOSED", "The connection is closed."),
    );
    this.pendingAck = null;
    this.inbound?.releaseBudget();
    this.inbound = null;
    this.port.close();
    this.options.onClose?.(error);
  }

  private fail(error: Error): void {
    this.closeWithError(error);
  }

  private get maxBulkBytes(): number {
    return this.options.maxBulkBytes ?? MAX_EXTENSION_RPC_BULK_BYTES;
  }

  private get maxIncomingBulkBytes(): number {
    return this.options.maxIncomingBulkBytes ?? this.maxBulkBytes;
  }

  private flush(): void {
    if (this.flushing || this.closed || !this.started) return;
    this.flushing = true;
    void this.flushOutgoing().finally(() => {
      this.flushing = false;
      if (this.outgoing.length > 0 && !this.closed) this.flush();
    });
  }

  private async flushOutgoing(): Promise<void> {
    try {
      while (this.outgoing.length > 0 && !this.closed) {
        const outbound = this.outgoing.shift()!;
        this.activeOutbound = outbound;
        try {
          await this.postWithAcknowledgement(outbound.frame, -1, 0);
          for (let transferIndex = 0; transferIndex < outbound.transfers.length; transferIndex++) {
            const transfer = outbound.transfers[transferIndex]!;
            let chunkIndex = 0;
            for (const data of transferChunks(transfer)) {
              const final = chunkIndex === transfer.chunkCount - 1;
              const frame: RpcChunkFrame = {
                transport: TRANSPORT_ID,
                version: TRANSPORT_VERSION,
                kind: "chunk",
                sequence: outbound.frame.sequence,
                transferIndex,
                chunkIndex,
                final,
                data,
              };
              await this.postWithAcknowledgement(frame, transferIndex, chunkIndex);
              chunkIndex++;
            }
            if (chunkIndex !== transfer.chunkCount) throw invalidRpcMessage();
          }
        } finally {
          outbound.releaseBudget();
          if (this.activeOutbound === outbound) {
            this.activeOutbound = null;
            this.outgoingCount--;
            this.outgoingBytes -= outbound.bytes;
          }
        }
      }
    } catch (error) {
      this.fail(normalizeValidationError(error));
    }
  }

  private async postWithAcknowledgement(
    frame: RpcControlFrame | RpcChunkFrame,
    transferIndex: number,
    chunkIndex: number,
  ): Promise<void> {
    const acknowledgement = new Promise<void>((resolve, reject) => {
      this.pendingAck = { sequence: frame.sequence, transferIndex, chunkIndex, resolve, reject };
    });
    const timer = setTimeout(
      () =>
        this.fail(
          createExtensionError(
            "ERR_CONNECTION_CLOSED",
            "The extension transport did not acknowledge a message.",
          ),
        ),
      30_000,
    );
    try {
      this.port.postMessage(frame);
      await acknowledgement;
    } finally {
      clearTimeout(timer);
      this.pendingAck = null;
    }
  }

  private receive(value: unknown): void {
    if (this.closed) return;
    try {
      if (!isPlainObject(value)) throw invalidRpcMessage();
      const kind = ownDataValue(value, "kind");
      if (kind === "control")
        this.receiveControl(validateControlFrame(value, this.maxIncomingBulkBytes));
      else if (kind === "chunk") this.receiveChunk(validateChunkFrame(value));
      else if (kind === "ack") this.receiveAck(validateAckFrame(value));
      else throw invalidRpcMessage();
    } catch (error) {
      this.fail(error instanceof Error ? error : invalidRpcMessage());
    }
  }

  private receiveControl(frame: RpcControlFrame): void {
    if (this.inbound || frame.sequence !== this.lastIncomingSequence + 1) throw invalidRpcMessage();
    this.lastIncomingSequence = frame.sequence;
    if (frame.transfers.length === 0) {
      this.dispatch(frame.message);
      this.acknowledge(frame.sequence, -1, 0);
      return;
    }
    const transfers: InboundTransfer[] = frame.transfers.map((descriptor) => ({
      descriptor,
      nextChunk: 0,
      offset: 0,
      bytes: null,
    }));
    const bulkBytes = frame.transfers.reduce(
      (count, descriptor) => count + descriptor.byteLength,
      0,
    );
    const releaseBudget = this.options.bulkBudget?.reserve(bulkBytes) ?? (() => undefined);
    this.inbound = { frame, transfers, releaseBudget };
    this.acknowledge(frame.sequence, -1, 0);
  }

  private receiveChunk(frame: RpcChunkFrame): void {
    const inbound = this.inbound;
    if (!inbound || frame.sequence !== inbound.frame.sequence) throw invalidRpcMessage();
    const expectedTransfer = inbound.transfers.findIndex(
      (item) => item.nextChunk < item.descriptor.chunkCount,
    );
    const transfer = inbound.transfers[frame.transferIndex];
    if (
      frame.transferIndex !== expectedTransfer ||
      !transfer ||
      frame.chunkIndex !== transfer.nextChunk ||
      frame.final !== (frame.chunkIndex === transfer.descriptor.chunkCount - 1) ||
      transfer.offset + frame.data.byteLength > transfer.descriptor.byteLength
    )
      throw invalidRpcMessage();
    transfer.bytes ??= new Uint8Array(transfer.descriptor.byteLength);
    transfer.bytes.set(frame.data, transfer.offset);
    transfer.offset += frame.data.byteLength;
    transfer.nextChunk++;
    if (frame.final) {
      if (transfer.offset !== transfer.descriptor.byteLength) throw invalidRpcMessage();
      transfer.value =
        transfer.descriptor.kind === "bytes"
          ? transfer.bytes
          : decodeStringTransfer(transfer.bytes);
    }
    this.acknowledge(frame.sequence, frame.transferIndex, frame.chunkIndex);
    if (inbound.transfers.every((item) => item.value !== undefined)) {
      for (const item of inbound.transfers) {
        applyTransferValue(inbound.frame.message, item.descriptor.path, item.value!);
      }
      this.inbound = null;
      try {
        this.dispatch(inbound.frame.message);
      } finally {
        inbound.releaseBudget();
      }
    }
  }

  private acknowledge(sequence: number, transferIndex: number, chunkIndex: number): void {
    this.port.postMessage({
      transport: TRANSPORT_ID,
      version: TRANSPORT_VERSION,
      kind: "ack",
      sequence,
      transferIndex,
      chunkIndex,
    } satisfies RpcAckFrame);
  }

  private receiveAck(frame: RpcAckFrame): void {
    const pending = this.pendingAck;
    if (
      !pending ||
      frame.sequence !== pending.sequence ||
      frame.transferIndex !== pending.transferIndex ||
      frame.chunkIndex !== pending.chunkIndex
    )
      throw invalidRpcMessage();
    this.pendingAck = null;
    pending.resolve();
  }

  private dispatch(message: RpcMessage): void {
    validateExtensionRpcMessage(message, this.maxIncomingBulkBytes);
    for (const listener of this.listeners) listener({ data: message });
  }
}

export function createExtensionRpcPort(
  port: ExtensionNativePort,
  options: ExtensionRpcPortOptions = {},
): RpcPort {
  return new ExtensionRpcPortAdapter(port, options);
}

type ScheduledEntry = {
  run(signal: AbortSignal): unknown;
  controller: AbortController;
  resolve(value: unknown): void;
  reject(error: Error): void;
  externalSignal?: AbortSignal;
  abortListener?: () => void;
  settled: boolean;
};

type OwnerBucket = {
  tokens: number;
  lastRefill: number;
  queue: ScheduledEntry[];
  running: Set<ScheduledEntry>;
};

function abortedError(): Error {
  return createExtensionError("ABORT_ERR", "The operation was aborted.");
}

function nowMilliseconds(): number {
  return globalThis.performance?.now() ?? Date.now();
}

export class ExtensionRpcScheduler {
  private readonly owners = new Map<string, OwnerBucket>();
  private runningCount = 0;
  private waitingCount = 0;
  private cursor = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  public schedule<T>(
    owner: string,
    run: (signal: AbortSignal) => T | PromiseLike<T>,
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    if (typeof owner !== "string" || owner.length === 0 || typeof run !== "function")
      return Promise.reject(invalidRpcMessage());
    if (options.signal?.aborted) return Promise.reject(abortedError());
    this.pump();
    const now = nowMilliseconds();
    let bucket = this.owners.get(owner);
    let created = false;
    if (!bucket) {
      bucket = { tokens: EXTENSION_RPC_RATE_BURST, lastRefill: now, queue: [], running: new Set() };
      this.owners.set(owner, bucket);
      created = true;
    }
    if (
      bucket.queue.length >= MAX_EXTENSION_RPC_WAITING_PER_INSTANCE ||
      this.waitingCount >= MAX_EXTENSION_RPC_WAITING
    ) {
      if (created) this.owners.delete(owner);
      return Promise.reject(extensionBusy());
    }

    return new Promise<T>((resolve, reject) => {
      const entry: ScheduledEntry = {
        run,
        controller: new AbortController(),
        resolve: (value) => resolve(value as T),
        reject,
        externalSignal: options.signal,
        settled: false,
      };
      if (options.signal) {
        entry.abortListener = () => this.abortEntry(bucket!, entry);
        options.signal.addEventListener("abort", entry.abortListener, { once: true });
      }
      bucket!.queue.push(entry);
      this.waitingCount++;
      this.pump();
    });
  }

  public cancelOwner(owner: string): void {
    const bucket = this.owners.get(owner);
    if (!bucket) return;
    for (const entry of bucket.queue.splice(0)) {
      this.waitingCount--;
      this.settle(entry, abortedError());
    }
    for (const entry of bucket.running) {
      entry.controller.abort();
      this.settle(entry, abortedError());
    }
    this.pump();
  }

  private abortEntry(bucket: OwnerBucket, entry: ScheduledEntry): void {
    const index = bucket.queue.indexOf(entry);
    if (index >= 0) {
      bucket.queue.splice(index, 1);
      this.waitingCount--;
      this.settle(entry, abortedError());
      this.pump();
      return;
    }
    if (bucket.running.has(entry)) {
      entry.controller.abort();
      this.settle(entry, abortedError());
    }
  }

  private settle(entry: ScheduledEntry, error?: Error, value?: unknown): void {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.abortListener && entry.externalSignal)
      entry.externalSignal.removeEventListener("abort", entry.abortListener);
    if (error) entry.reject(error);
    else entry.resolve(value);
  }

  private refill(bucket: OwnerBucket, now: number): void {
    if (now <= bucket.lastRefill) return;
    bucket.tokens = Math.min(
      EXTENSION_RPC_RATE_BURST,
      bucket.tokens + ((now - bucket.lastRefill) * EXTENSION_RPC_RATE_PER_SECOND) / 1_000,
    );
    bucket.lastRefill = now;
  }

  private start(bucket: OwnerBucket, entry: ScheduledEntry): void {
    bucket.tokens -= 1;
    bucket.running.add(entry);
    this.runningCount++;
    this.waitingCount--;
    void Promise.resolve()
      .then(() => {
        if (entry.controller.signal.aborted) throw abortedError();
        return entry.run(entry.controller.signal);
      })
      .then(
        (value) => this.settle(entry, undefined, value),
        (error: unknown) =>
          this.settle(entry, error instanceof Error ? error : new Error(String(error))),
      )
      .finally(() => {
        bucket.running.delete(entry);
        this.runningCount--;
        this.pump();
      });
  }

  private pump(): void {
    const now = nowMilliseconds();
    for (const [owner, bucket] of this.owners) {
      this.refill(bucket, now);
      if (
        bucket.queue.length === 0 &&
        bucket.running.size === 0 &&
        bucket.tokens >= EXTENSION_RPC_RATE_BURST
      ) {
        this.owners.delete(owner);
      }
    }
    while (this.runningCount < MAX_EXTENSION_RPC_RUNNING) {
      const ready = [...this.owners.entries()].filter(([, bucket]) => bucket.queue.length > 0);
      if (ready.length === 0) break;
      let selected: [string, OwnerBucket] | undefined;
      for (let attempt = 0; attempt < ready.length; attempt++) {
        const index = (this.cursor + attempt) % ready.length;
        const candidate = ready[index]!;
        const [, bucket] = candidate;
        this.refill(bucket, now);
        if (bucket.running.size < MAX_EXTENSION_RPC_RUNNING_PER_INSTANCE && bucket.tokens >= 1) {
          selected = candidate;
          this.cursor = (index + 1) % ready.length;
          break;
        }
      }
      if (!selected) break;
      const [, bucket] = selected;
      this.start(bucket, bucket.queue.shift()!);
    }
    this.armTimer();
  }

  private armTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    let delay = Number.POSITIVE_INFINITY;
    for (const bucket of this.owners.values()) {
      if (bucket.queue.length > 0 && this.runningCount < MAX_EXTENSION_RPC_RUNNING) {
        if (bucket.running.size < MAX_EXTENSION_RPC_RUNNING_PER_INSTANCE && bucket.tokens < 1) {
          delay = Math.min(delay, ((1 - bucket.tokens) * 1_000) / EXTENSION_RPC_RATE_PER_SECOND);
        }
      } else if (
        bucket.queue.length === 0 &&
        bucket.running.size === 0 &&
        bucket.tokens < EXTENSION_RPC_RATE_BURST
      ) {
        delay = Math.min(
          delay,
          ((EXTENSION_RPC_RATE_BURST - bucket.tokens) * 1_000) / EXTENSION_RPC_RATE_PER_SECOND,
        );
      }
    }
    if (Number.isFinite(delay)) {
      this.timer = setTimeout(
        () => {
          this.timer = null;
          this.pump();
        },
        Math.max(1, Math.ceil(delay)),
      );
      (this.timer as unknown as { unref?: () => void }).unref?.();
    }
  }
}
