/** Contents of meta.json, non-secret storage metadata that lives next to the log. */
export interface StorageMeta {
  /** Format provenance marker. */
  format: "statereplay";
  schemaVersion: number;
  createdAt: number;
  /** base64 random salt for scrypt key derivation, generated once per deployment. */
  kdfSalt: string;
}

/** One raw log line as streamed back for replay. */
export interface ReplayLine {
  lineNumber: number;
  raw: string;
  isLast: boolean;
  /** True only for a final line with no terminating newline (a crash mid-append). */
  truncated: boolean;
}

/**
 * Internal storage seam used by StateReplay. A backend only moves opaque lines
 * and metadata: encryption, validation, the integrity chain and replay logic
 * stay in StateReplay. Not exported from the package.
 *
 * Contract: lines are returned in append order; `appendLine` resolves per the
 * configured durability; `replaceLog` is atomic (old log or new log, never a
 * mix) and is never called concurrently with appends; at most one writer
 * holds the backend between `acquireLock` and `close`.
 */
export interface StorageBackend {
  /** Create the storage and make sure metadata exists. */
  ensureStorage(): Promise<void>;
  /** Read the storage metadata (e.g. the key derivation salt). */
  getMeta(): Promise<StorageMeta>;
  /** Atomically raise `schemaVersion`; no-op if already at or above `version`. */
  updateSchemaVersion(version: number): Promise<void>;
  /** Acquire the single-writer lock (may be a no-op when locking is disabled). */
  acquireLock(): Promise<void>;
  /** Discard leftovers of an interrupted compaction. Call only while holding the lock. */
  cleanupStaleCompaction(): Promise<void>;
  /** Append one line (no newline inside), resolving per the configured durability. */
  appendLine(line: string): Promise<void>;
  /** Wait until every append issued so far has been written. */
  drainWrites(): Promise<void>;
  /** Stream the raw log lines in order, flagging the last one. */
  replayLines(): AsyncGenerator<ReplayLine>;
  /** Current log size in bytes (0 if there is no log yet). */
  byteSize(): Promise<number>;
  /** Atomically replace the whole log with `lines`, in order. */
  replaceLog(lines: Iterable<string>): Promise<void>;
  /** Drain pending writes and release the lock. */
  close(): Promise<void>;
}
