# statereplay

## 0.4.0

### Minor Changes

- ebd6ebb: Add a log integrity chain (ADR 004): every line now carries a sequence number and a chained digest (HMAC-SHA256 with a domain-separated key derived from `secretKey` when one is set, plain SHA-256 otherwise). Replay verifies the chain, so deleted, duplicated or reordered lines are detected and handled by the existing `tolerantReplay` rule. `compact()` re-chains the log from a checkpoint line.

  Upgrade note: `meta.json` moves to schema version 2. Existing v1 logs are read as before and start chaining from the next append, but once a log has been written by this version, older versions of statereplay can no longer read it. Upgrade every process that shares a log before relying on it, and do not roll back after the first write.

- cb114e7: ### Express integration

  - `createStateReplayMiddleware` accepts an `authorize` option: `authorize?: (req) => boolean | Promise<boolean>`. It gates every endpoint under `basePath` (`health`, `states`, `states/:id`, `dashboard`). A request is served only when the callback resolves truthy; returning `false`, throwing, or rejecting fails closed with a generic `403 {"error":"forbidden"}`, no workflow state, no error message, no stack. Requests the middleware doesn't own (other paths or methods) never reach the callback, and omitting `authorize` keeps the previous behaviour unchanged.

- 5a9683c: Add log compaction: `compact()` atomically rewrites the log to the latest line per id (crash-safe, encryption-compatible, on-disk format unchanged), an `autoCompact: { minBytes, ratio }` option, and a `compactions` stat. Stale compaction temp files are cleaned up at init.
- 1accd92: Add `runStep(id, step, fn, opts?)`, run a step at most once across crashes (skips `fn` and returns the stored data if the step already SUCCEEDED/COMPLETED, otherwise records PROCESSING -> SUCCESS/FAILED). Add `listByStatus(status)`, `getIncomplete()`, and an in-memory `getHistory(id)` bounded by the new `historyLimit` option (default 50, rebuilt on replay). Document `StatePayload.meta`. The on-disk log format is unchanged.

## 0.3.0

### Minor Changes

- cb9bdcf: Harden the log against tampering, and make failed startups recoverable.

  ### Security

  - **Encrypted records now authenticate their `id` and `ts`.** AES-256-GCM previously covered only the payload, so anyone with write access to the log could move a valid ciphertext under a different `id`, or replay it with a new timestamp, and it would decrypt cleanly. `v|id|ts` is now passed as AEAD associated data, so any such relocation fails the auth-tag check.
  - **Plaintext lines are rejected in an encrypted log.** A forged unencrypted entry used to replay as trusted state, meaning encryption provided no integrity for the log as a whole. When a `secretKey` is configured, a non-encrypted line is now treated as corrupt.
  - **Replay applies the same validation as `setState`.** `step`, `status`, and the 256-character `id` limit were only enforced on write, so a hand-edited log could load states the public API would reject. Bad entries now follow the normal corrupt-line rule (skipped when `tolerantReplay`, thrown otherwise).

  ### Reliability

  - **`meta.json` is now fsynced on creation.** It holds `kdfSalt`, which is unrecoverable, a crash right after storage init could leave it empty and render every encrypted line permanently undecryptable.
  - **The advisory lock carries a nonce.** Stale-lock stealing re-checks the record before removing it, and both `close()` and the exit handler only unlink a lockfile still bearing our own nonce, so a lock belonging to another process is never evicted.
  - **A failed `init()` releases the lock and can be retried.** A strict-mode replay failure used to strand the lockfile and cache the rejected promise, permanently bricking that storage path for the process.
  - **Non-cloneable payloads are rejected before the write is made durable.** Values that `JSON.stringify` accepts but `structuredClone` rejects (e.g. functions) were persisted and only then threw, leaving the cache out of sync with the log.

  ### Express integration

  - A malformed percent-escape in `/states/:id` (e.g. `/states/%`) returned a 500 with a stack trace and absolute filesystem paths; it now returns a 400.
  - `/states` is bounded (`?limit`, default 500) and reports `total`/`returned`, instead of deep-cloning and serializing the entire cache on every dashboard poll.
  - Responses set `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`; the dashboard sets a `Content-Security-Policy`.
  - The mount prefix no longer matches a longer sibling route (`/_statereplay_admin` is left to your own handlers).

  ### Release

  - The release workflow now actually publishes: `changesets/action` had no `publish` step or `NPM_TOKEN`, so it could only ever open a version PR. Added npm provenance via `publishConfig`.

## 0.2.0

### Minor changes

- **Express integration** (`statereplay/express`), `createStateReplayMiddleware(replay, { basePath, enableDashboard })` serves read-only `health` / `states` / `states/:id` endpoints plus an inlined, auto-refreshing dashboard. `express` is an optional peer dependency (types-only import; no runtime cost). Dev/staging only, see the README security note.
- **Benchmarks** (`bench/setState.bench.ts`, mitata), `setState` throughput/p50/p99 across `none`/`flush`/`fsync`/`fsync+group-commit`, replay throughput, and a bytes/id memory estimate. Run via `npm run bench` (non-gating in CI).

### Patch changes

- **Group commit now actually batches concurrent `setState` calls.** Appends are issued eagerly so writes arriving in the same tick share a single `fsync`, while the cache/event apply stays serialized in call order. Under concurrency, `fsync` throughput now approaches `flush` levels (~15x the serial-fsync rate in local benchmarks), fulfilling the durability-vs-throughput design target.

## 0.1.0

Initial public release, durable, crash-safe workflow state with replay.

### Features

- `createStateReplay()` / `StateReplay<TData>`, persist workflow state to a durable, append-only JSONL log and replay it on restart.
- **Durable by default**, `fsync` (fdatasync) per write with group-commit; selectable `flush` / `none` levels.
- **Single-writer safe**, advisory `O_EXCL` lockfile with dead-PID stealing on the same host.
- **Streaming replay**, line-by-line via `readline`; the log is never loaded whole into memory.
- **Crash semantics**, a truncated trailing line is skipped as a benign `replayWarning`; interior corruption is skipped (tolerant) or throws (`tolerantReplay: false`).
- **Optional at-rest encryption**, AES-256-GCM with a random per-deployment scrypt salt stored in `meta.json`.
- **Immutable reads**, `getState` / `getAllStates` return frozen deep clones.
- **Typed events**, `ready`, `change`, `replayWarning`, `error`; observability via `getStats()`.
- Zero runtime dependencies. Dual ESM + CJS, Node >= 18.
