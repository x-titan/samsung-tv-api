import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { discover, hidePin, pair, showPin } from "./pairing.js";
import { OrsaySocket } from "./socket.js";
import {
  SamsungTvError, type Config, type Device, type Diagnostic, type Job,
  type Operation, type OperationOptions, type Session, type TVOptions,
} from "./types.js";

export type { Device, Diagnostic, Operation, OperationOptions, Phase, Session, TVOptions } from "./types.js";

export { SamsungTvError };

function milliseconds(value: number, min = 0) {
  if (!Number.isInteger(value) || value < min || value > 2147483647) {
    throw new SamsungTvError("INVALID_OPTION", `Expected integer milliseconds >= ${min}`);
  }
  return value;
}

function sessionData({ sessionId, aesKey }: Session): Session {
  if (!/^\d+$/.test(String(sessionId)) || !Number.isSafeInteger(Number(sessionId)) ||
      typeof aesKey !== "string" || !/^[\da-f]{32}$/i.test(aesKey)) {
    throw new SamsungTvError("INVALID_SESSION", "Expected a numeric sessionId and 16-byte hex aesKey");
  }
  return { sessionId, aesKey };
}

/**
 * One instance per TV. Async operations accept { signal, timeoutMs }. Deadlines
 * include queue and cooldown time. Lifecycle failures reject with SamsungTvError.
 * Listen for 'diagnostic' for per-operation results, including individual key
 * failures when several calls are queued. No PIN or session is saved to disk.
 *
 * const tv = new SamsungTV();
 * await tv.requestPin(); // initializes automatically
 * await tv.confirmPin(pinShownOnTv);
 * await tv.connect();
 * const sent = await tv.sendKey("KEY_INFO");
 * tv.close();
 */
export class SamsungTV extends EventEmitter<{ diagnostic: [Diagnostic] }> {
  #config: Config;
  #device?: Device;
  #identity?: Session;
  #connection?: OrsaySocket;
  #pinRequested = false;
  #lifetime = new AbortController();
  #queue = new Set<() => void>();
  #active?: Job;
  #lastClick?: { key: string; time: number };
  #lastError: SamsungTvError | null = null;
  #lastResult: Diagnostic | null = null;

  constructor({
    ip = process.env.TV_IP || "192.168.8.100",
    appId = process.env.TV_APP_ID || "721b6fce-4ee6-48ba-8045-955a539edadb",
    userId = process.env.TV_USER_ID || "654321",
    gapMs = 120, repeatGapMs = 240, timeoutMs = 10000, session,
  }: TVOptions = {}) {
    super();
    this.#config = {
      ip, appId, userId,
      gapMs: milliseconds(gapMs),
      repeatGapMs: milliseconds(repeatGapMs, gapMs),
      timeoutMs: milliseconds(timeoutMs, 1),
    };
    if (session != null) this.#identity = sessionData(session);
  }

  get device() { return this.#device; }
  get connected() { return !!this.#connection?.ready; }
  get paired() { return !!this.#identity; }
  get lastError() { return this.#lastError; }
  get lastResult() { return this.#lastResult; }
  get state() {
    return {
      closed: this.#lifetime.signal.aborted, connected: this.connected,
      paired: this.paired, pinRequested: this.#pinRequested,
      operation: this.#active?.operation ?? null, phase: this.#active?.phase ?? null,
      queued: this.#queue.size,
    };
  }

  /** Sensitive. Pass back as new SamsungTV({ session }) only for the same TV. */
  exportSession() {
    return this.#identity ? { ...this.#identity } : null;
  }

  init(options?: OperationOptions) {
    return this.#run("init", options, job => this.#init(job));
  }

  async #init(job: Job) {
    if (!this.#device) {
      job.enter("discovery");
      const device = await discover(this.#config.ip, job.signal);
      job.signal.throwIfAborted();
      this.#device = device;
    }
    return this.#device;
  }

  requestPin(options?: OperationOptions) {
    return this.#run("requestPin", options, async job => {
      await this.#init(job);
      this.#drop();
      this.#pinRequested = false;
      await showPin(this.#config, job);
      job.signal.throwIfAborted();
      this.#pinRequested = true;
    });
  }

  confirmPin(pin: string, options?: OperationOptions) {
    return this.#run("confirmPin", options, async job => {
      const digits = String(pin).trim();
      if (!/^\d{4}$/.test(digits)) throw new SamsungTvError("INVALID_PIN", "Expected four PIN digits");
      await this.#init(job);
      this.#drop();
      const identity = await pair(this.#config, digits, job);
      job.signal.throwIfAborted();
      this.#identity = sessionData(identity);
      this.#pinRequested = false;
      job.enter("hidePin");
      await hidePin(this.#config.ip, job.signal);
    });
  }

  connect(options?: OperationOptions) {
    return this.#run("connect", options, async job => { await this.#connect(job); });
  }

  async #connect(job: Job) {
    if (this.#connection?.ready) return this.#connection;
    if (this.#pinRequested || !this.#identity) {
      throw new SamsungTvError("PAIRING_REQUIRED", "Confirm the current TV PIN or supply a session");
    }
    this.#drop();
    const connection = new OrsaySocket(this.#identity, error => {
      if (this.#connection !== connection) return;
      this.#connection = undefined;
      error.operation = "socket";
      error.phase = "idle";
      this.#report({ operation: "socket", phase: "idle", ok: false, error, timings: {}, totalMs: 0 });
    });
    this.#connection = connection;
    try {
      await connection.connect(this.#config.ip, job.signal, job.enter);
      return connection;
    } catch (error) {
      this.#drop();
      throw error;
    }
  }

  // Start the gap when the previous click settles, including the TV's reply.
  // An interrupted write may have reached the TV, so it also incurs a gap.
  async #pace(key: string, job: Job) {
    if (!this.#lastClick) return;
    const repeat = this.#lastClick.key === key;
    const gap = repeat ? this.#config.repeatGapMs : this.#config.gapMs;
    const until = this.#lastClick.time + gap;
    if (until <= performance.now()) return;
    job.enter(repeat ? "repeatCooldown" : "cooldown");
    do {
      await sleep(Math.ceil(until - performance.now()), undefined, { signal: job.signal });
    } while (performance.now() < until);
  }

  /**
   * Each key-down or repeat is a Click. Repeats can share an AbortSignal to
   * cancel remaining clicks on release. Unacknowledged keys are never replayed.
   * @returns {Promise<boolean>} True means the TV acknowledged SendRemoteKey.
   */
  async sendKey(key: string, options?: OperationOptions): Promise<boolean> {
    try {
      await this.#run("sendKey", options, async job => {
        if (typeof key !== "string" || !/^KEY_[A-Z0-9_]+$/.test(key)) {
          throw new SamsungTvError("INVALID_KEY", "Expected a KEY_* code");
        }
        await this.#pace(key, job);
        job.signal.throwIfAborted();
        const connection = await this.#connect(job);
        job.enter("write");
        try {
          await connection.click(key, job.signal, job.enter);
        } catch (error) {
          if (!(error instanceof SamsungTvError && error.code === "KEY_REJECTED")) this.#drop();
          throw error;
        } finally {
          this.#lastClick = { key, time: performance.now() };
        }
      }, key);
      return true;
    } catch {
      return false;
    }
  }

  #drop() {
    this.#connection?.close();
    this.#connection = undefined;
  }

  /** Release the socket, retaining the session for connect() or the next key. */
  disconnect(options?: OperationOptions) {
    return this.#run("disconnect", options, () => this.#drop());
  }

  /** Terminal and idempotent. Cancel active and queued work immediately. */
  close() {
    if (this.#lifetime.signal.aborted) return;
    this.#lifetime.abort(new SamsungTvError("CLOSED", "TV client closed"));
    this.#drop();
    this.#identity = undefined;
    this.#pinRequested = false;
  }

  #report(result: Diagnostic) {
    if (result.error) this.#lastError = result.error;
    this.#lastResult = result;
    this.emit("diagnostic", result);
  }

  // A waiting job can be removed immediately on cancellation. The active job
  // retains the queue until its HTTP request, socket wait or sleep has unwound.
  #acquire(job: Job) {
    return new Promise<void>((resolve, reject) => {
      const cancel = () => {
        this.#queue.delete(start);
        reject(job.signal.reason);
      };
      const start = () => {
        job.signal.removeEventListener("abort", cancel);
        this.#queue.delete(start);
        this.#active = job;
        resolve();
      };
      if (this.#active) {
        this.#queue.add(start);
        job.signal.addEventListener("abort", cancel, { once: true });
      } else {
        start();
      }
    });
  }

  async #run<T>(
    operation: Operation, options: OperationOptions | undefined,
    execute: (job: Job) => T | Promise<T>, key?: string,
  ): Promise<T> {
    const start = performance.now();
    let since = start;
    let timer: NodeJS.Timeout | undefined;
    const timings: Diagnostic["timings"] = {};
    const job: Job = {
      signal: this.#lifetime.signal,
      operation, phase: "queue",
      enter(phase) {
        job.signal.throwIfAborted();
        const now = performance.now();
        timings[job.phase] = now - since;
        since = now;
        job.phase = phase;
      },
    };
    const result: Diagnostic = { operation, key, timings, ok: false, totalMs: 0, phase: "queue" };
    try {
      const timeoutMs = milliseconds(options?.timeoutMs ?? this.#config.timeoutMs, 1);
      const deadline = new AbortController();
      const signals = [this.#lifetime.signal, deadline.signal];
      if (options?.signal != null) signals.push(options.signal);
      job.signal = AbortSignal.any(signals);
      job.signal.throwIfAborted();
      timer = setTimeout(() => deadline.abort(
        new SamsungTvError("TIMEOUT", `${operation} exceeded ${timeoutMs} ms`),
      ), timeoutMs);
      await this.#acquire(job);
      job.enter("prepare");
      const value = await execute(job);
      job.signal.throwIfAborted();
      result.ok = true;
      return value;
    } catch (failure) {
      const cause: unknown = job.signal.aborted ? job.signal.reason : failure;
      let error;
      if (cause instanceof SamsungTvError) {
        error = new SamsungTvError(cause.code, cause.message, cause.cause);
      } else if (job.signal.aborted) {
        error = new SamsungTvError("ABORTED", "Operation aborted", cause);
      } else {
        const detail = cause as NodeJS.ErrnoException | undefined;
        const code = detail?.code ?? (detail?.cause as NodeJS.ErrnoException | undefined)?.code;
        error = new SamsungTvError(code ?? "TV_ERROR", detail?.message ?? "Operation failed", cause);
      }
      result.error = Object.assign(error, { operation, key, phase: job.phase });
      throw error;
    } finally {
      clearTimeout(timer);
      const now = performance.now();
      timings[job.phase] = now - since;
      if (this.#active === job) {
        this.#active = undefined;
        this.#queue.values().next().value?.();
      }
      this.#report({ ...result, phase: job.phase, totalMs: now - start });
    }
  }
}

export default SamsungTV;
