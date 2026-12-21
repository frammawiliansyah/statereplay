---
"statereplay": minor
---

Add log integrity chain (ADR 004): per-line `seq` and chained digest (`HMAC-SHA256` with a domain-separated key derived from `secretKey` when set, plain `SHA-256` otherwise), replay verification under `tolerantReplay`, `meta.json` schema version bump to 2 with legacy v1 read compatibility, and checkpoint-based re-chaining in `compact()`.
