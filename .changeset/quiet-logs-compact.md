---
"statereplay": minor
---

Add log compaction: `compact()` atomically rewrites the log to the latest line per id (crash-safe, encryption-compatible, on-disk format unchanged), an `autoCompact: { minBytes, ratio }` option, and a `compactions` stat. Stale compaction temp files are cleaned up at init.
