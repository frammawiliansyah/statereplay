# ADR 004 — Log integrity chain

- **Status:** Proposed
- **Date:** 2026-12-21

## Context

Encrypted lines authenticate their own `id` and `ts` (AES-GCM associated data), so a single line cannot be forged or relocated. But whole lines can still be **deleted, duplicated or reordered** without detection: removing a `SUCCESS` line silently rolls a workflow back to `PROCESSING`, which can re-run a side effect. Plaintext logs have no integrity at all.

## Decision (proposed)

Add a per-line monotonically increasing sequence number and a chained digest: `h_n = HMAC(key, h_{n-1} || seq || line)` (HMAC keyed by `secretKey`; plain SHA-256 when unencrypted, which detects accidental damage only). Replay verifies the chain; a gap, repeat or break is treated as corruption under the existing `tolerantReplay` rule. Compaction (ADR 005) rewrites the chain from a signed checkpoint line.

This changes the on-disk format, so it needs a format version bump in `meta.json` and a read path for old logs.

## Consequences

**Positive:** detects deleted, reordered or truncated-in-the-middle records for encrypted logs.

**Negative:** format migration; a tail truncation by an attacker remains undetectable without an external anchor; extra CPU per line; compaction must re-chain.

## Alternatives considered

- **Sequence numbers only:** cheap, catches gaps, but not edits to a line body in plaintext logs.
- **External anchoring (periodic digest stored elsewhere):** stronger, but out of scope for a single-host library.

See also [ADR 001](./001-append-only-log.md).
