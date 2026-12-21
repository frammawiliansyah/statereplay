import { EventEmitter } from "node:events";
import type {
  CompactionResult,
  RunStepOptions,
  StateChangeEvent,
  StateEntry,
  StatePayload,
  StateReplayEventMap,
  StateReplayOptions,
  StateReplayStats,
  StateStatus,
} from "../types/index.js";
import { CryptoUtil, type EncryptedBlob, GENESIS_HASH } from "./CryptoUtil.js";
import { CURRENT_SCHEMA_VERSION, FileManager } from "./FileManager.js";
import type { StorageBackend } from "./StorageBackend.js";
import {
  StateReplayClosedError,
  StateReplayConfigError,
  StateReplayDecryptError,
  StateReplayError,
  StateReplayValidationError,
} from "./errors.js";

const LEGACY_SCHEMA_VERSION = 1 as const;
const MAX_ID_LENGTH = 256;
const DEFAULT_HISTORY_LIMIT = 50;
const INCOMPLETE_STATUSES: ReadonlySet<StateStatus> = new Set<StateStatus>([
  "PROCESSING",
  "PENDING",
]);
const VALID_STATUSES: ReadonlySet<StateStatus> = new Set<StateStatus>([
  "PENDING",
  "PROCESSING",
  "SUCCESS",
  "FAILED",
  "COMPLETED",
]);

interface LogEntryPlainBody<TData> {
  v: typeof CURRENT_SCHEMA_VERSION;
  seq: number;
  id: string;
  ts: number;
  payload: StatePayload<TData>;
}

interface LogEntryEncryptedBody {
  v: typeof CURRENT_SCHEMA_VERSION;
  seq: number;
  id: string;
  ts: number;
  enc: true;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  data: string;
}

interface LogEntryCheckpointBody {
  v: typeof CURRENT_SCHEMA_VERSION;
  seq: number;
  type: "checkpoint";
  ts: number;
}

type LogEntryBody<TData> =
  | LogEntryPlainBody<TData>
  | LogEntryEncryptedBody
  | LogEntryCheckpointBody;

interface ChainState {
  expectedSeq: number;
  prevHash: string;
  hasSeenChained: boolean;
}

interface StateSnapshot<TData> {
  id: string;
  ts: number;
  payload: StatePayload<TData>;
  encrypted?: EncryptedBlob;
}

type DecodedEntry<TData> =
  | {
      kind: "checkpoint";
      seq: number;
      hash: string;
    }
  | {
      kind: "state";
      version: typeof LEGACY_SCHEMA_VERSION | typeof CURRENT_SCHEMA_VERSION;
      seq?: number;
      hash?: string;
      id: string;
      ts: number;
      payload: StatePayload<TData>;
      /** Present for v2 encrypted entries so compaction can reuse ciphertext verbatim. */
      encrypted?: EncryptedBlob;
    };

/** Frozen deep clone, the read/event boundary that keeps the live cache unreachable to callers. */
function cloneFrozen<T>(value: T): Readonly<T> {
  return Object.freeze(structuredClone(value));
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

// Typed EventEmitter: Node's EventEmitter is not generic, so we declaration-merge typed
// on/once/off/emit overloads over the class.
type Listener<A extends unknown[]> = (...args: A) => void;
export interface StateReplay<TData = Record<string, unknown>> {
  on<E extends keyof StateReplayEventMap<TData>>(
    e: E,
    l: Listener<StateReplayEventMap<TData>[E]>,
  ): this;
  once<E extends keyof StateReplayEventMap<TData>>(
    e: E,
    l: Listener<StateReplayEventMap<TData>[E]>,
  ): this;
  off<E extends keyof StateReplayEventMap<TData>>(
    e: E,
    l: Listener<StateReplayEventMap<TData>[E]>,
  ): this;
  emit<E extends keyof StateReplayEventMap<TData>>(
    e: E,
    ...args: StateReplayEventMap<TData>[E]
  ): boolean;
}

/** Set only for the duration of a synchronous constructor call by {@link createStateReplayWithBackend}. */
let injectedBackend: StorageBackend | undefined;

/**
 * Orchestrator: in-memory cache, public API, typed events, stats, lifecycle.
 * Holds zero raw `fs` calls, all I/O is delegated to a {@link StorageBackend}.
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: interface adds only typed on/once/off/emit overloads (typed-EventEmitter pattern).
export class StateReplay<TData = Record<string, unknown>> extends EventEmitter {
  private readonly options: StateReplayOptions;
  private readonly fileManager: StorageBackend;
  private readonly tolerantReplay: boolean;
  private readonly encryptEnabled: boolean;
  private encryptionKey?: Buffer;
  private chainKey?: Buffer;
  private lastSeq = 0;
  private lastHash: string = GENESIS_HASH;

  private readonly cache = new Map<string, StatePayload<TData>>();
  private readonly history = new Map<string, Readonly<StatePayload<TData>>[]>();
  private readonly historyLimit: number;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly stats: StateReplayStats = {
    eventCount: 0,
    idCount: 0,
    logSizeBytes: 0,
    lastReplayDurationMs: 0,
    lastWriteAt: null,
    compactions: 0,
  };
  /** Set while a compaction runs; `setState` waits on it so no append interleaves. */
  private compaction?: { done: Promise<void>; result: Promise<CompactionResult> };
  private closed = false;
  private _ready = false;
  private initPromise?: Promise<void>;

  constructor(options: StateReplayOptions) {
    super();
    this.options = options;
    this.tolerantReplay = options.tolerantReplay ?? true;
    this.encryptEnabled = options.encrypt ?? false;
    const historyLimit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    if (!Number.isInteger(historyLimit) || historyLimit < 0) {
      throw new StateReplayConfigError("historyLimit must be a non-negative integer");
    }
    this.historyLimit = historyLimit;
    this.fileManager =
      injectedBackend ??
      new FileManager({
        storagePath: options.storagePath,
        logFileName: options.logFileName,
        durability: options.durability,
        lock: options.lock,
        lockStaleMs: options.lockStaleMs,
      });
    if (options.autoInit === true) {
      // Advanced path: a failed init surfaces on the 'error' channel (see the factory docs).
      this.init().catch((err) => this.emit("error", toError(err)));
    }
  }

  /** True once replay has completed. */
  get ready(): boolean {
    return this._ready;
  }

  /** Idempotent: ensureStorage -> acquireLock -> replay -> emit('ready'). */
  async init(): Promise<void> {
    if (this._ready) {
      return;
    }
    // A failed init must not be cached: it would brick the instance, since the
    // lock is released below and a retry could legitimately succeed.
    this.initPromise ??= this.doInit().catch((err: unknown) => {
      this.initPromise = undefined;
      throw err;
    });
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    if (this.encryptEnabled && this.options.secretKey === undefined) {
      throw new StateReplayConfigError("encrypt: true requires a secretKey");
    }
    await this.fileManager.ensureStorage();
    await this.fileManager.acquireLock();
    try {
      await this.fileManager.cleanupStaleCompaction();
      if (this.options.secretKey !== undefined) {
        const meta = await this.fileManager.getMeta();
        const resolved = CryptoUtil.resolveKey(
          this.options.secretKey,
          Buffer.from(meta.kdfSalt, "base64"),
        );
        this.chainKey = CryptoUtil.deriveChainKey(resolved);
        if (this.encryptEnabled) {
          this.encryptionKey = resolved;
        }
      }
      const start = Date.now();
      await this.replay();
      this.stats.lastReplayDurationMs = Date.now() - start;
      this.stats.idCount = this.cache.size;
      this.stats.logSizeBytes = await this.fileManager.byteSize();
    } catch (err) {
      // Release the lock we just took, otherwise a strict-mode replay failure
      // leaves a live lockfile behind and no instance able to use it.
      this.cache.clear();
      this.history.clear();
      this.lastSeq = 0;
      this.lastHash = GENESIS_HASH;
      this.encryptionKey = undefined;
      this.chainKey = undefined;
      await this.fileManager.close().catch(() => {});
      throw err;
    }
    this._ready = true;
    this.emit("ready");
  }

  async setState(id: string, payload: StatePayload<TData>): Promise<void> {
    if (this.closed) {
      throw new StateReplayClosedError("setState called after close()");
    }
    if (!this._ready) {
      await this.init();
    }
    this.validateId(id);
    this.validatePayload(payload);
    while (this.compaction !== undefined) {
      await this.compaction.done;
    }
    if (this.closed) {
      throw new StateReplayClosedError("setState called after close()");
    }
    const stored: StatePayload<TData> = { ...payload, timestamp: payload.timestamp ?? Date.now() };
    const signed = this.signEntry(
      id,
      stored.timestamp ?? Date.now(),
      stored,
      this.lastSeq,
      this.lastHash,
    );
    this.lastSeq = signed.nextSeq;
    this.lastHash = signed.nextHash;
    const line = signed.line;
    // Issue the append NOW (synchronously) so concurrent setState calls reach the storage backend in the
    // same tick and share a single group-committed fsync, that is what makes `fsync` viable as the
    // default. The cache/stat/event apply is still serialized in call order via writeQueue, and
    // never runs before this line's durability level is met.
    const durable = this.fileManager.appendLine(line);
    const op = this.writeQueue.then(async () => {
      await durable;
      this.applyWrite(id, stored, line);
    });
    this.writeQueue = op.catch(() => {});
    return op;
  }

  getState(id: string): Readonly<StatePayload<TData>> | undefined {
    const cached = this.cache.get(id);
    return cached === undefined ? undefined : cloneFrozen(cached);
  }

  getAllStates(): ReadonlyMap<string, Readonly<StatePayload<TData>>> {
    const out = new Map<string, Readonly<StatePayload<TData>>>();
    for (const [id, payload] of this.cache) {
      out.set(id, cloneFrozen(payload));
    }
    return out;
  }

  listIds(): string[] {
    return [...this.cache.keys()];
  }

  /** Entries whose latest status is `status`, as ids plus cloned payloads (cache order). */
  listByStatus(status: StateStatus): StateEntry<TData>[] {
    const out: StateEntry<TData>[] = [];
    for (const [id, payload] of this.cache) {
      if (payload.status === status) {
        out.push({ id, payload: cloneFrozen(payload) });
      }
    }
    return out;
  }

  /** Entries whose latest status is PROCESSING or PENDING, the work a crash left unfinished. */
  getIncomplete(): StateEntry<TData>[] {
    const out: StateEntry<TData>[] = [];
    for (const [id, payload] of this.cache) {
      if (INCOMPLETE_STATUSES.has(payload.status)) {
        out.push({ id, payload: cloneFrozen(payload) });
      }
    }
    return out;
  }

  /**
   * In-memory transition history for `id`, oldest first, capped at `historyLimit`.
   * Rebuilt from the log on replay; never persisted separately.
   */
  getHistory(id: string): ReadonlyArray<Readonly<StatePayload<TData>>> {
    return (this.history.get(id) ?? []).map((p) => cloneFrozen(p));
  }

  /**
   * Run `fn` at most once per (id, step) across crashes. If the latest state for `id` is this
   * `step` with status SUCCESS/COMPLETED, returns its stored `data` without calling `fn`.
   * Otherwise records PROCESSING, runs `fn`, then records SUCCESS (data = result), or FAILED
   * (error = message) and rethrows. A leftover PROCESSING from a crash re-runs `fn`, so it must
   * still be idempotent or guarded. Concurrent calls for the same id are not de-duplicated.
   */
  async runStep<T extends TData = TData>(
    id: string,
    step: string,
    fn: () => Promise<T> | T,
    opts?: RunStepOptions,
  ): Promise<T> {
    const current = this.getState(id);
    if (
      current?.step === step &&
      (current.status === "SUCCESS" || current.status === "COMPLETED")
    ) {
      return structuredClone(current.data) as T;
    }
    const meta = opts?.meta;
    const withMeta = (p: StatePayload<TData>): StatePayload<TData> =>
      meta === undefined ? p : { ...p, meta: { ...meta } };
    await this.setState(id, withMeta({ step, status: "PROCESSING" }));
    let result: T;
    try {
      result = await fn();
    } catch (err) {
      try {
        await this.setState(id, withMeta({ step, status: "FAILED", error: errMessage(err) }));
      } catch {
        // Recording the failure is best-effort; the caller must see the original error.
      }
      throw err;
    }
    await this.setState(id, withMeta({ step, status: "SUCCESS", data: result }));
    return result;
  }

  getStats(): StateReplayStats {
    return { ...this.stats };
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.writeQueue.catch(() => {});
    await this.compaction?.result.catch(() => {});
    await this.fileManager.close();
  }

  /**
   * Rewrite the log so it holds a checkpoint line followed by the latest line per id,
   * re-chained from genesis. Existing v2 encrypted ciphertexts are reused verbatim so
   * their AAD stays valid; legacy v1 encrypted entries are re-encrypted to v2. Runs under
   * the write gate so no `setState` append interleaves, and is crash-safe (see ADR 004
   * and ADR 005). Concurrent calls share one run.
   */
  async compact(): Promise<CompactionResult> {
    if (this.closed) {
      throw new StateReplayClosedError("compact called after close()");
    }
    if (this.compaction !== undefined) {
      return this.compaction.result;
    }
    let release!: () => void;
    const done = new Promise<void>((r) => {
      release = r;
    });
    const result = (async () => {
      try {
        if (!this._ready) {
          await this.init();
        }
        await this.writeQueue;
        return await this.runCompaction();
      } finally {
        this.compaction = undefined;
        release();
      }
    })();
    this.compaction = { done, result };
    return result;
  }

  // --- internals -------------------------------------------------------------

  /** Apply an already-durable write to the cache, stats, and `change` event, serialized in call order. */
  private applyWrite(id: string, payload: StatePayload<TData>, line: string): void {
    const cachedPrev = this.cache.get(id);
    const previous = cachedPrev === undefined ? null : cloneFrozen(cachedPrev);
    const current = cloneFrozen(payload);
    this.cache.set(id, current);
    this.recordHistory(id, current);
    this.stats.eventCount += 1;
    this.stats.lastWriteAt = payload.timestamp ?? Date.now();
    this.stats.idCount = this.cache.size;
    this.stats.logSizeBytes += Buffer.byteLength(line, "utf8") + 1;
    const event: StateChangeEvent<TData> = { id, previous, current };
    this.emit("change", event);
    this.maybeAutoCompact();
  }

  private maybeAutoCompact(): void {
    const cfg = this.options.autoCompact;
    if (cfg === undefined || this.closed || this.compaction !== undefined) {
      return;
    }
    const { eventCount, idCount, logSizeBytes } = this.stats;
    if (logSizeBytes <= cfg.minBytes || idCount === 0 || eventCount / idCount <= cfg.ratio) {
      return;
    }
    this.compact().catch((err: unknown) => {
      // Background maintenance must not crash the process; surface it only if someone listens.
      if (this.listenerCount("error") > 0) {
        this.emit("error", toError(err));
      }
    });
  }

  /** Stream the log keeping the last valid entry per id, re-chain from a checkpoint line, and swap atomically. */
  private async runCompaction(): Promise<CompactionResult> {
    await this.fileManager.drainWrites();
    const bytesBefore = await this.fileManager.byteSize();
    const eventsBefore = this.stats.eventCount;
    const scanState: ChainState = {
      expectedSeq: 1,
      prevHash: GENESIS_HASH,
      hasSeenChained: false,
    };
    // Map preserves first-seen order, so replay of the new log yields the same id order.
    const latest = new Map<string, StateSnapshot<TData>>();
    for await (const { lineNumber, raw, truncated } of this.fileManager.replayLines()) {
      try {
        const decoded = this.decodeAndVerifyLine(raw, scanState);
        this.advanceChain(scanState, decoded);
        if (decoded.kind === "state") {
          latest.set(decoded.id, {
            id: decoded.id,
            ts: decoded.ts,
            payload: decoded.payload,
            encrypted: decoded.encrypted,
          });
        }
      } catch (err) {
        // Same rule as replay: tolerant skips (and the line is dropped), strict aborts compaction.
        this.handleCorruptLine(lineNumber, truncated, err);
      }
    }
    const outLines: string[] = [];
    let nextSeq = 0;
    let nextHash = GENESIS_HASH;
    if (latest.size > 0) {
      const checkpoint = this.signCheckpoint(Date.now());
      outLines.push(checkpoint.line);
      nextSeq = checkpoint.nextSeq;
      nextHash = checkpoint.nextHash;
      for (const entry of latest.values()) {
        const signed = this.signEntry(
          entry.id,
          entry.ts,
          entry.payload,
          nextSeq,
          nextHash,
          entry.encrypted,
        );
        outLines.push(signed.line);
        nextSeq = signed.nextSeq;
        nextHash = signed.nextHash;
      }
    }
    await this.fileManager.replaceLog(outLines);
    await this.fileManager.updateSchemaVersion(CURRENT_SCHEMA_VERSION);
    this.lastSeq = nextSeq;
    this.lastHash = nextHash;
    this.stats.eventCount = latest.size;
    this.stats.logSizeBytes = await this.fileManager.byteSize();
    this.stats.compactions += 1;
    return {
      eventsBefore,
      eventsAfter: latest.size,
      bytesBefore,
      bytesAfter: this.stats.logSizeBytes,
    };
  }

  private recordHistory(id: string, payload: Readonly<StatePayload<TData>>): void {
    if (this.historyLimit === 0) {
      return;
    }
    let list = this.history.get(id);
    if (list === undefined) {
      list = [];
      this.history.set(id, list);
    }
    list.push(payload);
    if (list.length > this.historyLimit) {
      list.splice(0, list.length - this.historyLimit);
    }
  }

  private signBody(
    body: LogEntryBody<TData>,
    prevHash: string,
  ): {
    line: string;
    nextSeq: number;
    nextHash: string;
  } {
    const hash = CryptoUtil.chainHash(prevHash, body.seq, JSON.stringify(body), this.chainKey);
    return {
      line: JSON.stringify({ ...body, hash }),
      nextSeq: body.seq,
      nextHash: hash,
    };
  }

  private signCheckpoint(ts: number): { line: string; nextSeq: number; nextHash: string } {
    const body: LogEntryCheckpointBody = {
      v: CURRENT_SCHEMA_VERSION,
      seq: 1,
      type: "checkpoint",
      ts,
    };
    return this.signBody(body, GENESIS_HASH);
  }

  private signEntry(
    id: string,
    ts: number,
    payload: StatePayload<TData>,
    prevSeq: number,
    prevHash: string,
    reusedEncrypted?: EncryptedBlob,
  ): { line: string; nextSeq: number; nextHash: string } {
    const seq = prevSeq + 1;
    if (this.encryptEnabled && this.encryptionKey !== undefined) {
      const blob =
        reusedEncrypted ??
        CryptoUtil.encrypt(
          JSON.stringify(payload),
          this.encryptionKey,
          CryptoUtil.aad(CURRENT_SCHEMA_VERSION, id, ts),
        );
      const body: LogEntryEncryptedBody = {
        v: CURRENT_SCHEMA_VERSION,
        seq,
        id,
        ts,
        enc: true,
        alg: "aes-256-gcm",
        iv: blob.iv,
        tag: blob.tag,
        data: blob.data,
      };
      return this.signBody(body, prevHash);
    }
    const body: LogEntryPlainBody<TData> = { v: CURRENT_SCHEMA_VERSION, seq, id, ts, payload };
    return this.signBody(body, prevHash);
  }

  private advanceChain(state: ChainState, decoded: DecodedEntry<TData>): void {
    if (decoded.kind === "checkpoint") {
      state.hasSeenChained = true;
      state.expectedSeq = decoded.seq + 1;
      state.prevHash = decoded.hash;
      return;
    }
    if (
      decoded.version === CURRENT_SCHEMA_VERSION &&
      decoded.seq !== undefined &&
      decoded.hash !== undefined
    ) {
      state.hasSeenChained = true;
      state.expectedSeq = decoded.seq + 1;
      state.prevHash = decoded.hash;
    }
  }

  private async replay(): Promise<void> {
    const chainState: ChainState = {
      expectedSeq: 1,
      prevHash: GENESIS_HASH,
      hasSeenChained: false,
    };
    for await (const { lineNumber, raw, truncated } of this.fileManager.replayLines()) {
      try {
        const decoded = this.decodeAndVerifyLine(raw, chainState);
        this.advanceChain(chainState, decoded);
        if (decoded.kind === "state") {
          const frozen = cloneFrozen(decoded.payload);
          this.cache.set(decoded.id, frozen);
          this.recordHistory(decoded.id, frozen);
          this.stats.eventCount += 1;
        }
      } catch (err) {
        this.handleCorruptLine(lineNumber, truncated, err);
      }
    }
    this.lastSeq = chainState.expectedSeq - 1;
    this.lastHash = chainState.prevHash;
  }

  private decodeAndVerifyLine(raw: string, state: ChainState): DecodedEntry<TData> {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.v === LEGACY_SCHEMA_VERSION) {
      if (state.hasSeenChained) {
        throw new StateReplayValidationError(
          "Encountered an unchained v1 line after chained v2 entries",
        );
      }
      return this.decodeLegacyLine(parsed);
    }
    if (parsed.v !== CURRENT_SCHEMA_VERSION) {
      // Unknown/newer schema version (file written by a newer StateReplay) -> corrupt-line rule.
      throw new StateReplayValidationError(`Unsupported log schema version: ${String(parsed.v)}`);
    }
    if (typeof parsed.seq !== "number" || !Number.isSafeInteger(parsed.seq) || parsed.seq < 1) {
      throw new StateReplayValidationError("Log entry is missing a valid positive integer seq");
    }
    if (parsed.type === "checkpoint") {
      if (typeof parsed.ts !== "number") {
        throw new StateReplayValidationError("Checkpoint entry is missing a numeric ts");
      }
      if (state.expectedSeq !== 1 || state.prevHash !== GENESIS_HASH) {
        throw new StateReplayValidationError(
          "Checkpoint line must start the integrity chain at seq 1",
        );
      }
      const hash = this.verifyChainLink(parsed, state);
      return { kind: "checkpoint", seq: parsed.seq, hash };
    }
    if (typeof parsed.id !== "string") {
      throw new StateReplayValidationError("Log entry is missing a string id");
    }
    if (typeof parsed.ts !== "number") {
      throw new StateReplayValidationError("Log entry is missing a numeric ts");
    }
    const decoded = this.decodePayload(parsed, CURRENT_SCHEMA_VERSION);
    // Replay must hold the same bar as setState: a log entry that could never
    // have been written through the public API is corrupt, not merely unusual.
    this.validateId(decoded.id);
    this.validatePayload(decoded.payload);
    // Verify chain after payload decode so decryption/AAD/downgrade errors keep
    // surfacing as StateReplayDecryptError while gaps/duplicates/reorders/edits
    // surface as StateReplayValidationError.
    const hash = this.verifyChainLink(parsed, state);
    return {
      kind: "state",
      version: CURRENT_SCHEMA_VERSION,
      seq: parsed.seq,
      hash,
      id: decoded.id,
      ts: parsed.ts,
      payload: decoded.payload,
      encrypted:
        parsed.enc === true
          ? { iv: String(parsed.iv), tag: String(parsed.tag), data: String(parsed.data) }
          : undefined,
    };
  }

  private decodeLegacyLine(parsed: Record<string, unknown>): DecodedEntry<TData> {
    if (typeof parsed.id !== "string") {
      throw new StateReplayValidationError("Log entry is missing a string id");
    }
    if (typeof parsed.ts !== "number") {
      throw new StateReplayValidationError("Log entry is missing a numeric ts");
    }
    const decoded = this.decodePayload(parsed, LEGACY_SCHEMA_VERSION);
    this.validateId(decoded.id);
    this.validatePayload(decoded.payload);
    return {
      kind: "state",
      version: LEGACY_SCHEMA_VERSION,
      id: decoded.id,
      ts: parsed.ts,
      payload: decoded.payload,
    };
  }

  private verifyChainLink(parsed: Record<string, unknown>, state: ChainState): string {
    const seq = parsed.seq as number;
    if (seq > state.expectedSeq) {
      throw new StateReplayValidationError(
        `Integrity chain gap: expected seq ${state.expectedSeq}, got ${seq}`,
      );
    }
    if (seq < state.expectedSeq) {
      throw new StateReplayValidationError(
        `Integrity chain duplicate or out-of-order seq: expected seq ${state.expectedSeq}, got ${seq}`,
      );
    }
    const { hash, ...body } = parsed;
    const expected = CryptoUtil.chainHash(state.prevHash, seq, JSON.stringify(body), this.chainKey);
    if (!CryptoUtil.verifyChainHash(expected, hash)) {
      throw new StateReplayValidationError(`Integrity chain hash mismatch at seq ${seq}`);
    }
    return hash as string;
  }

  private decodePayload(
    parsed: Record<string, unknown>,
    version: number,
  ): {
    id: string;
    payload: StatePayload<TData>;
  } {
    const id = parsed.id as string;
    const ts = parsed.ts as number;
    if (parsed.enc === true) {
      if (this.encryptionKey === undefined) {
        throw new StateReplayDecryptError(
          "Encountered an encrypted line but no secretKey is configured",
        );
      }
      const blob: EncryptedBlob = {
        iv: String(parsed.iv),
        tag: String(parsed.tag),
        data: String(parsed.data),
      };
      const plaintext = CryptoUtil.decrypt(
        blob,
        this.encryptionKey,
        CryptoUtil.aad(version, id, ts),
      );
      return { id, payload: JSON.parse(plaintext) as StatePayload<TData> };
    }
    // Encrypted store, plaintext line: refuse the downgrade. Accepting it would
    // let anyone with write access inject trusted state without the key.
    if (this.encryptionKey !== undefined) {
      throw new StateReplayDecryptError(
        "Encountered a plaintext line in an encrypted log; refusing to trust it",
      );
    }
    if (typeof parsed.payload !== "object" || parsed.payload === null) {
      throw new StateReplayValidationError("Log entry is missing a payload object");
    }
    return { id, payload: parsed.payload as StatePayload<TData> };
  }

  private handleCorruptLine(lineNumber: number, truncated: boolean, err: unknown): void {
    if (truncated) {
      // Truncated tail (crash mid-append): benign, never fatal, even in strict mode.
      this.emit("replayWarning", {
        lineNumber,
        message: `Skipped trailing partial line: ${errMessage(err)}`,
        fatal: false,
      });
      return;
    }
    if (this.tolerantReplay) {
      this.emit("replayWarning", {
        lineNumber,
        message: `Skipped corrupt line: ${errMessage(err)}`,
        fatal: false,
      });
      return;
    }
    // Strict mode: fail closed.
    if (err instanceof StateReplayError) {
      throw err;
    }
    throw new StateReplayValidationError(`Corrupt log line ${lineNumber}: ${errMessage(err)}`, {
      cause: err,
    });
  }

  private validateId(id: string): void {
    if (typeof id !== "string" || id.length === 0) {
      throw new StateReplayValidationError("id must be a non-empty string");
    }
    if (id.length > MAX_ID_LENGTH) {
      throw new StateReplayValidationError(`id exceeds the ${MAX_ID_LENGTH}-character limit`);
    }
  }

  private validatePayload(payload: StatePayload<TData>): void {
    if (typeof payload !== "object" || payload === null) {
      throw new StateReplayValidationError("payload must be an object");
    }
    if (typeof payload.step !== "string" || payload.step.length === 0) {
      throw new StateReplayValidationError("payload.step must be a non-empty string");
    }
    if (!VALID_STATUSES.has(payload.status)) {
      throw new StateReplayValidationError(
        `payload.status must be one of: ${[...VALID_STATUSES].join(", ")}`,
      );
    }
    try {
      JSON.stringify(payload);
    } catch (err) {
      throw new StateReplayValidationError("payload.data must be JSON-serializable", {
        cause: err,
      });
    }
    try {
      // The cache stores a structured clone, so anything JSON tolerates but
      // structuredClone rejects (functions, symbols) must fail here, before the
      // line is made durable, or the log and the cache would diverge.
      structuredClone(payload);
    } catch (err) {
      throw new StateReplayValidationError("payload must be structured-cloneable", {
        cause: err,
      });
    }
  }
}

/**
 * Recommended entry point: constructs and awaits `init()`.
 * A failed init rejects the returned promise, no floating-promise footgun.
 */
export async function createStateReplay<TData = Record<string, unknown>>(
  options: StateReplayOptions,
): Promise<StateReplay<TData>> {
  const sr = new StateReplay<TData>({ ...options, autoInit: false });
  await sr.init();
  return sr;
}

/**
 * Internal (not exported from the package entry point): like {@link createStateReplay}
 * but on a caller-supplied storage backend. Used by tests; the public option is deferred.
 */
export async function createStateReplayWithBackend<TData = Record<string, unknown>>(
  options: StateReplayOptions,
  backend: StorageBackend,
): Promise<StateReplay<TData>> {
  injectedBackend = backend;
  let sr: StateReplay<TData>;
  try {
    sr = new StateReplay<TData>({ ...options, autoInit: false });
  } finally {
    injectedBackend = undefined;
  }
  await sr.init();
  return sr;
}
