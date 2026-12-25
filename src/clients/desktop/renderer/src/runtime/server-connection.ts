import type { AgwDesktopBridge } from "@desktop/shared/contracts";
import {
  getEffectiveActiveServerProfile,
  type DesktopRuntimeState,
  type ServerInfo,
  type ServerProfile,
} from "./runtime-model";

export const SERVER_WAIT_SECONDS = 120;

class ServerConnectionError extends Error {}

export async function probeServer(
  profile: ServerProfile,
  token: string | null,
  signal?: AbortSignal,
): Promise<ServerInfo> {
  let response: Response;
  try {
    response = await fetch(`${profile.baseUrl.replace(/\/+$/u, "")}/api/server-info`, {
      credentials: "omit",
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      signal,
    });
  } catch (error) {
    signal?.throwIfAborted();
    throw new ServerConnectionError(
      error instanceof Error ? error.message : "Unable to reach Agw Server.",
    );
  }
  if ([408, 502, 503, 504].includes(response.status)) {
    await response.body?.cancel();
    throw new ServerConnectionError(`HTTP ${response.status} ${response.statusText}`);
  }
  let body: { title?: string; data?: ServerInfo };
  try {
    body = (await response.json()) as typeof body;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof TypeError) throw new ServerConnectionError(error.message);
    throw error;
  }
  if (!response.ok || !body.data) throw new Error(body.title || "Unable to reach Agw Server.");
  return body.data;
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

type ConnectionRuntime = Pick<AgwDesktopBridge, "getRuntimeState"> &
  Partial<
    Pick<AgwDesktopBridge, "waitForLocalDaemon" | "onLocalServerRuntimeChanged" | "markStartup">
  >;

export async function connectServer(
  initialState: DesktopRuntimeState,
  runtime: ConnectionRuntime,
  signal: AbortSignal,
): Promise<{ state: DesktopRuntimeState; info: ServerInfo }> {
  signal.throwIfAborted();
  const profile = getEffectiveActiveServerProfile(initialState);
  const local = profile.kind === "local";
  const deadline = new AbortController();
  const timeout = setTimeout(() => deadline.abort(), SERVER_WAIT_SECONDS * 1_000);
  const waitingSignal = AbortSignal.any([signal, deadline.signal]);
  let changed = new AbortController();
  let unsubscribe: (() => void) | undefined;
  let lastError = "";
  let daemonError: string | void = undefined;
  try {
    if (local) {
      if (runtime.waitForLocalDaemon) {
        daemonError = await abortable(runtime.waitForLocalDaemon(), waitingSignal);
        waitingSignal.throwIfAborted();
      }
      unsubscribe = runtime.onLocalServerRuntimeChanged?.(() => changed.abort());
    }
    for (;;) {
      waitingSignal.throwIfAborted();
      // 先监听再读取，实例变化时丢弃旧响应。Subscribe before reading and discard stale responses.
      changed = new AbortController();
      const state = local
        ? await abortable(runtime.getRuntimeState(), waitingSignal)
        : initialState;
      if (changed.signal.aborted) continue;
      const currentProfile = getEffectiveActiveServerProfile(state);
      if (currentProfile.kind !== profile.kind || currentProfile.id !== profile.id)
        throw new DOMException("The active Server profile changed.", "AbortError");
      const attempt = new AbortController();
      const attemptTimeout = setTimeout(() => attempt.abort(), local ? 3_000 : 10_000);
      try {
        runtime.markStartup?.("probe-start");
        const info = await probeServer(
          currentProfile,
          state.activeToken,
          AbortSignal.any([waitingSignal, attempt.signal, changed.signal]),
        );
        waitingSignal.throwIfAborted();
        if (changed.signal.aborted) continue;
        return { state, info };
      } catch (error) {
        waitingSignal.throwIfAborted();
        if (changed.signal.aborted) continue;
        if (attempt.signal.aborted) lastError = "The Server did not respond.";
        else if (error instanceof ServerConnectionError) lastError = error.message;
        else throw error;
      } finally {
        clearTimeout(attemptTimeout);
      }

      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await abortable(
          new Promise<void>((resolve) => {
            retryTimer = setTimeout(resolve, 1_000);
          }),
          AbortSignal.any([waitingSignal, changed.signal]),
        );
      } catch (error) {
        if (!changed.signal.aborted) throw error;
      } finally {
        clearTimeout(retryTimer);
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.signal.aborted) {
      const reason = daemonError || lastError;
      throw new Error(
        `Unable to reach Agw Server after ${SERVER_WAIT_SECONDS} seconds.${reason ? ` ${reason}` : ""}`,
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    unsubscribe?.();
  }
}
