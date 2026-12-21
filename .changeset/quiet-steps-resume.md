---
"statereplay": minor
---

Add `runStep(id, step, fn, opts?)` — run a step at most once across crashes (skips `fn` and returns the stored data if the step already SUCCEEDED/COMPLETED, otherwise records PROCESSING → SUCCESS/FAILED). Add `listByStatus(status)`, `getIncomplete()`, and an in-memory `getHistory(id)` bounded by the new `historyLimit` option (default 50, rebuilt on replay). Document `StatePayload.meta`. The on-disk log format is unchanged.
