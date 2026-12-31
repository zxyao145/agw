type Waiter = {
  signal: AbortSignal;
  resolve(): void;
  reject(error: unknown): void;
  abort(): void;
};

/** 页面媒体读取的并发限制。The concurrency limit for media reads on one page. */
export class MediaRequestBroker {
  private active = 0;
  private readonly waiting: Waiter[] = [];

  public get activeCount(): number {
    return this.active;
  }

  public get queuedCount(): number {
    return this.waiting.length;
  }

  public async run<T>(signal: AbortSignal, request: () => Promise<T>): Promise<T> {
    await this.acquire(signal);
    try {
      signal.throwIfAborted();
      return await request();
    } finally {
      this.release();
    }
  }

  private acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.active < 4) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        resolve,
        reject,
        abort: () => {
          const index = this.waiting.indexOf(waiter);
          if (index >= 0) this.waiting.splice(index, 1);
          reject(signal.reason);
        },
      };
      this.waiting.push(waiter);
      signal.addEventListener("abort", waiter.abort, { once: true });
    });
  }

  private release(): void {
    this.active -= 1;
    while (this.waiting.length > 0) {
      const waiter = this.waiting.shift()!;
      waiter.signal.removeEventListener("abort", waiter.abort);
      if (waiter.signal.aborted) {
        waiter.reject(waiter.signal.reason);
        continue;
      }
      this.active += 1;
      waiter.resolve();
      return;
    }
  }
}

export const mediaRequestBroker = new MediaRequestBroker();
