# ADR 005 — Log compaction (snapshot-and-rename)

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

[ADR 001](./001-append-only-log.md) made the log append-only, so it grows with every transition and replay is O(events). Only the *latest* line per id affects replayed state (last-write-wins), so everything older is dead weight.

## Decision

`compact()` rewrites the log so it contains exactly the latest valid line per id, in first-seen id order (so replay yields an identical `Map`, including iteration order).

1. **Gate.** A compaction gate is raised synchronously; `setState` calls wait on it before issuing their append. `compact()` then awaits the write queue (every earlier `setState` has been applied) and drains FileManager's pending appends, so no append can interleave with the rewrite.
2. **Snapshot.** The log is streamed once, decoding each line with the normal replay path (including AEAD verification), keeping the last raw line per id. Memory is O(live ids).
3. **Write temp.** The lines go to `<log>.compact.tmp` in the **same directory** (rename must not cross filesystems), `fsync`ed, `0600`.
4. **Swap.** `rename(tmp, log)` is atomic on POSIX (and replaces on Windows), followed by an `fsync` of the directory. The append handle is closed before and lazily reopened on the new inode after.
5. **Stats.** `eventCount` becomes the number of lines kept, `logSizeBytes` the new size, `compactions` increments.

**On-disk format is unchanged.** Lines are copied verbatim — nothing is re-serialised.

**Encryption.** Encrypted lines are reused as-is rather than re-encrypted. Their GCM tag is bound to `v|id|ts` (see `CryptoUtil.aad`), which does not change, so they stay valid; avoiding re-encryption also avoids needing the plaintext/AAD again and never produces a second ciphertext for the same record. Each line is verified while being read, so a forged or moved ciphertext is rejected exactly as in replay.

**Corrupt lines.** The same rule as replay (§7): tolerant mode skips (emitting `replayWarning`) and the line is dropped from the snapshot; `tolerantReplay: false` aborts the compaction with the original log untouched, so evidence is never silently discarded in strict mode.

**Crash safety.** Before the rename the old log is untouched (a crash leaves only a stale temp); after it the new log is complete (the temp was fully fsynced first). Stale `<log>.compact.tmp` files are removed during `init()` after the lock is acquired. If compaction throws, the temp file is removed and the old log keeps serving appends.

**Auto-compaction.** `autoCompact: { minBytes, ratio }` checks after each applied write: if `logSizeBytes > minBytes` and `eventCount / idCount > ratio`, a background compaction starts. Failures are emitted on `'error'` only when a listener exists (never crash the process for maintenance). `close()` waits for an in-flight compaction.

## Consequences

- Log size is bounded by roughly one line per live id, and replay time with it.
- **Compaction discards history.** Anything that wants past transitions of an id (audit trails, history readers) loses them. Do not enable it if you need the full log.
- During compaction, writes briefly stall (the rewrite is O(live ids) I/O plus two fsyncs).
- Peak extra disk usage is about the size of the compacted log.
- Hard-linked or externally tailed logs: the rename replaces the inode, so a `tail -f` follower must reopen.
- Single-process only, like the rest of the design: the lock is what makes the fixed temp name safe. With `lock: false` do not run concurrent instances.

## Alternatives considered

- **Re-encrypt from the cache:** needs the original `ts` per record for the AAD and yields new ciphertext for no benefit.
- **In-place truncate/rewrite:** a crash mid-way destroys the only copy.
- **Segmented log + snapshot file:** more robust long-term but changes the on-disk layout; out of scope here.
