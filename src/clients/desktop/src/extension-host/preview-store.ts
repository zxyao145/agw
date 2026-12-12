import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ImagePreviewRequest } from "../../renderer/src/runtime/extensions/extension-bridge-broker";
import {
  EXTENSION_PREVIEW_HOST,
  extensionPreviewExtensions,
  extensionPreviewName,
} from "../shared/extension-preview";

export class ExtensionPreviewStore {
  public constructor(private readonly directory: string) {}

  public async store(request: ImagePreviewRequest): Promise<string> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const name = `${randomUUID()}.${extensionPreviewExtensions[request.type]}`;
    await writeFile(join(this.directory, name), request.data, { flag: "wx", mode: 0o600 });
    return `agw://${EXTENSION_PREVIEW_HOST}/${name}`;
  }

  public async release(src: string): Promise<void> {
    const name = extensionPreviewName(new URL(src));
    if (name !== null) await rm(join(this.directory, name), { force: true });
  }
}
