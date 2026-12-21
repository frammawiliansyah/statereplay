# ADR 003 — Pluggable storage backend

- **Status:** Proposed
- **Date:** 2026-12-21

## Context

`FileManager` couples StateReplay to a local JSONL file, an `O_EXCL` lockfile and `fdatasync`. Some users want other durable stores (SQLite, an object store, a network volume with its own locking) without forking the library. The project promises **zero runtime dependencies**.

## Decision (proposed)

Introduce a small internal interface, with the current file implementation as the default:

```ts
interface StorageBackend {
  open(): Promise<void>;                        // acquire lock, recover
  append(lines: string[]): Promise<void>;       // durable per the configured level
  readAll(): AsyncIterable<string>;             // raw lines, in order
  compact(lines: Iterable<string>): Promise<void>; // atomic replace
  close(): Promise<void>;                       // release lock
}
```

Encryption, validation and replay stay in `StateReplay`; the backend only moves opaque lines. Third-party backends ship as separate packages, so the core keeps zero dependencies.

## Consequences

**Positive:** testable in-memory backend; room for SQLite or cloud stores; clearer seam for ADR 005 (compaction).

**Negative:** the interface freezes semantics (ordering, atomic compaction, single-writer) that every backend must honour; weaker backends could silently break durability guarantees.

## Alternatives considered

- **Built-in SQLite:** adds a native or WASM dependency, violating the zero-dependency goal.
- **Do nothing:** simplest, but forks stay the only extension path.

See also [ADR 001](./001-append-only-log.md), [ADR 002](./002-durability-and-locking.md).
