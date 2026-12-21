# ADR 003 - Pluggable storage backend

- **Status:** Accepted (internal only)
- **Date:** 2026-12-21

## Context

`FileManager` couples StateReplay to a local JSONL file, an `O_EXCL` lockfile and `fdatasync`. Some users want other durable stores (SQLite, an object store, a network volume with its own locking) without forking the library. The project promises **zero runtime dependencies**.

## Decision

Introduce a small internal interface, with the current file implementation as the default. It lives in `src/core/StorageBackend.ts` and is not exported from the package. It mirrors what `StateReplay` really calls on `FileManager` (method names kept as they were):

```ts
interface StorageBackend {
  ensureStorage(): Promise<void>;                  // create storage + metadata
  getMeta(): Promise<StorageMeta>;                 // kdfSalt, schemaVersion
  updateSchemaVersion(version: number): Promise<void>;
  acquireLock(): Promise<void>;                    // single writer
  cleanupStaleCompaction(): Promise<void>;         // recover after a crash
  appendLine(line: string): Promise<void>;         // durable per the configured level
  drainWrites(): Promise<void>;
  replayLines(): AsyncGenerator<ReplayLine>;       // raw lines, in order, last one flagged
  byteSize(): Promise<number>;
  replaceLog(lines: Iterable<string>): Promise<void>; // atomic replace
  close(): Promise<void>;                          // drain + release lock
}
```

Encryption, validation, the integrity chain and replay stay in `StateReplay`; the backend only moves opaque lines and metadata. Third-party backends would ship as separate packages, so the core keeps zero dependencies.

### What was done

- `FileManager` now `implements StorageBackend`; its behaviour and the on-disk format are unchanged.
- `StateReplay` depends on the `StorageBackend` type and still default-constructs `FileManager` from its options.
- An internal `createStateReplayWithBackend` (not exported from `src/index.ts`) lets tests supply a backend.
- An in-memory backend under `tests/helpers/` exercises `StateReplay` end to end (set, reopen, compact, encryption, integrity chain, lock).

### Deferred

No public option (such as `backend`) is added. Exposing it would freeze the interface semantics (ordering, atomic replace, single-writer, durability) for third parties, so it waits until the interface has proven itself, for example through ADR 005 (compaction).

## Consequences

**Positive:** testable in-memory backend; room for SQLite or cloud stores; clearer seam for ADR 005 (compaction).

**Negative:** the interface freezes semantics (ordering, atomic compaction, single-writer) that every backend must honour; weaker backends could silently break durability guarantees.

## Alternatives considered

- **Built-in SQLite:** adds a native or WASM dependency, violating the zero-dependency goal.
- **Do nothing:** simplest, but forks stay the only extension path.

See also [ADR 001](./001-append-only-log.md), [ADR 002](./002-durability-and-locking.md).
