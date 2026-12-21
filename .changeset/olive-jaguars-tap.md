---
"statereplay": minor
---

### Express integration

- `createStateReplayMiddleware` accepts an `authorize` option: `authorize?: (req) => boolean | Promise<boolean>`. It gates every endpoint under `basePath` (`health`, `states`, `states/:id`, `dashboard`). A request is served only when the callback resolves truthy; returning `false`, throwing, or rejecting fails closed with a generic `403 {"error":"forbidden"}` — no workflow state, no error message, no stack. Requests the middleware doesn't own (other paths or methods) never reach the callback, and omitting `authorize` keeps the previous behaviour unchanged.
