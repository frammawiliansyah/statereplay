---
"statereplay": minor
---

Add a log integrity chain (ADR 004): every line now carries a sequence number and a chained digest (HMAC-SHA256 with a domain-separated key derived from `secretKey` when one is set, plain SHA-256 otherwise). Replay verifies the chain, so deleted, duplicated or reordered lines are detected and handled by the existing `tolerantReplay` rule. `compact()` re-chains the log from a checkpoint line.

Upgrade note: `meta.json` moves to schema version 2. Existing v1 logs are read as before and start chaining from the next append, but once a log has been written by this version, older versions of statereplay can no longer read it. Upgrade every process that shares a log before relying on it, and do not roll back after the first write.
