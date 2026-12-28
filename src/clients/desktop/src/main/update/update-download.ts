import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";

import type { DesktopUpdateCheckResult } from "../../shared/contracts";
import type { DesktopFetcher } from "./github-release-updater";

type UpdateAsset = NonNullable<DesktopUpdateCheckResult["asset"]>;

export async function downloadDesktopUpdate(
  fetcher: DesktopFetcher,
  asset: UpdateAsset,
  file: string,
  progress: (percent: number) => void,
): Promise<void> {
  const response = await fetcher(asset.url, {
    signal: AbortSignal.timeout(30 * 60_000),
    credentials: "omit",
  });
  if (!response.ok || !response.body)
    throw new Error(`Desktop update download failed (HTTP ${response.status}).`);

  const hash = createHash("sha256");
  let received = 0;
  let percent = 0;
  await pipeline(
    async function* () {
      for await (const chunk of response.body!) {
        received += chunk.byteLength;
        if (received > asset.size) throw new Error("Desktop update exceeds its published size.");
        hash.update(chunk);
        const next = Math.floor((received * 100) / asset.size);
        if (next !== percent) {
          percent = next;
          progress(percent);
        }
        yield chunk;
      }
    },
    createWriteStream(file, { flags: "wx", mode: 0o600 }),
  );
  if (received !== asset.size || `sha256:${hash.digest("hex")}` !== asset.digest)
    throw new Error("Desktop update failed SHA-256 or size verification.");
}

// 仅通过本机地址把已校验的 ZIP 交给 Squirrel.Mac，由它验证签名并替换应用。
// Hand the verified ZIP to Squirrel.Mac over loopback for signature checks and replacement.
export async function serveMacUpdate(
  file: string,
  size: number,
  version: string,
  consume: (feed: string) => Promise<void>,
): Promise<void> {
  const path = `/${randomUUID()}`;
  const server = createServer((request, response) => {
    if (request.url === path) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ url: `${feed}/update.zip`, name: version, version }));
    } else if (request.url === `${path}/update.zip`) {
      response.writeHead(200, { "Content-Type": "application/zip", "Content-Length": size });
      void pipeline(createReadStream(file), response).catch((error) => response.destroy(error));
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing local update address.");
  const feed = `http://127.0.0.1:${address.port}${path}`;
  try {
    await consume(feed);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
