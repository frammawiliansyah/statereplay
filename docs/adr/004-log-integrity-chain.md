# ADR 004 - Log integrity chain

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

Encrypted lines authenticate their own `id` and `ts` (AES-GCM associated data), so a single line cannot be forged or relocated. But whole lines can still be **deleted, duplicated or reordered** without detection: removing a `SUCCESS` line silently rolls a workflow back to `PROCESSING`, which can re-run a side effect. Plaintext logs have no integrity at all.

## Decision

Bump the on-disk format version in `meta.json` and log entries to `2`, and add a per-line monotonically increasing sequence number (`seq`, starting at `1`) and chained digest (`hash`, 64 lowercase hex characters):

- `h_0` (genesis hash) is 64 hex zeros.
- `h_n = HMAC-SHA256(chainKey, h_{n-1} || "|" || seq || "|" || line)` when `secretKey` is set (whether or not `encrypt` is enabled), where `chainKey` is derived from the resolved key with a domain-separated HMAC (`"statereplay:chain-key:v2"`) so it never reuses the AES-GCM encryption key directly.
- `h_n = SHA-256(h_{n-1} || "|" || seq || "|" || line)` when `secretKey` is not set (detects accidental damage only).
- `line` is the JSON serialization of the entry object without the `hash` field.

**Replay verification:**

- Lines are decoded and decrypted first so AES-GCM, AAD, and plaintext-downgrade failures continue to surface as `StateReplayDecryptError`.
- Payload validation runs next, followed by chain verification (`seq` equality against `expectedSeq`, and constant-time `timingSafeEqual` digest comparison).
- A gap, duplicate, out-of-order `seq`, or hash mismatch is treated as a corrupt line (`StateReplayValidationError`) under the existing `tolerantReplay` rule.
- In tolerant mode, a skipped corrupt line does not advance `expectedSeq` or `prevHash`. Inserted garbage lines are skipped while later valid lines still verify; deletions or edits in the middle stop subsequent lines from being trusted until repaired or compacted.

**Backward compatibility:**

- Legacy `v: 1` unchained lines remain readable before any `v: 2` line is seen. Encrypted `v: 1` lines are decrypted with their original `1|id|ts` AAD.
- The next append to a legacy log writes a `v: 2` line starting at `seq: 1` chained from the genesis hash.
- Any `v: 1` line appearing after a `v: 2` chained line is rejected as a corrupt downgrade.

**Compaction (ADR 005):**

- `compact()` rewrites the log starting from a `type: "checkpoint"` line at `seq: 1` (chained from the genesis hash), followed by each kept latest state entry re-chained at `seq: 2, 3, ...`.
- Existing `v: 2` encrypted ciphertexts are reused verbatim (since `seq` and `hash` are outside the AES-GCM AAD `v|id|ts`); legacy `v: 1` encrypted entries are re-encrypted with `v: 2` AAD during compaction.
- If the log has no valid entries, compaction writes an empty log.
- When compaction succeeds on a legacy storage directory (`schemaVersion < 2`), `meta.json` is atomically updated to `schemaVersion: 2` while preserving `format`, `createdAt`, and `kdfSalt`.
- A checkpoint line is only accepted at `seq: 1` chained from genesis and does not count toward `stats.eventCount`.

## Consequences

**Positive:** detects deleted, duplicated, reordered, modified, or middle-truncated records for logs with `secretKey` set, and accidental corruption for unkeyed plaintext logs. Existing `v: 1` logs continue to open without manual migration.

**Negative:** format version bump to `2`; a tail truncation of complete lines from the very end remains undetectable without an external anchor; extra CPU per line for hashing; compaction adds one checkpoint line and must re-chain entries.

## Alternatives considered

- **Sequence numbers only:** cheap, catches gaps, but not edits to a line body in plaintext logs.
- **External anchoring (periodic digest stored elsewhere):** stronger, but out of scope for a single-host library.
- **Reusing the AES-GCM key directly for HMAC:** simpler, but avoids key separation between AEAD and MAC primitives.

See also [ADR 001](./001-append-only-log.md) and [ADR 005](./005-log-compaction.md).
