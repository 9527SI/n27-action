// One callback in flight at a time. No timers or background work survive
// a failed scan. Stage transitions occur only between drained worker queues.
export class AuditProgress {
  #listener;
  #signal;
  #phase;
  #projectFiles = 0;
  #storeFiles = 0;
  #bytes = 0n;
  #next = 0;
  #now;

  constructor(listener, signal, now = () => performance.now()) {
    this.#listener = listener;
    this.#signal = signal;
    this.#now = now;
  }

  stage(phase) {
    this.#phase = phase;
    return this.#send();
  }

  files(count) {
    if (this.#phase === 'projects') this.#projectFiles += count;
    else this.#storeFiles += count;
    if (this.#now() >= this.#next) return this.#send();
  }

  read(bytes) {
    this.#bytes += BigInt(bytes);
    if (this.#now() >= this.#next) return this.#send();
  }

  async #send() {
    this.#signal?.throwIfAborted();
    this.#next = Infinity;
    const send = this.#listener;
    await send(Object.freeze({
      phase: this.#phase,
      projectFiles: this.#projectFiles,
      storeFiles: this.#storeFiles,
      contentBytesRead: String(this.#bytes),
    }));
    this.#signal?.throwIfAborted();
    this.#next = this.#now() + 1000;
  }
}
