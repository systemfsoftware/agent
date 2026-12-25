---
'@systemfsoftware/agent': minor
'@systemfsoftware/agent-platform-cloudflare': minor
---

`CodeMode.resumable` continues a program after its host stops. The program, its calls and the host's own state are saved together before any call starts. A readonly or idempotent method that was cut off runs again; any other is reported to the program as `CallOutcomeUncertain` and never starts twice. On Cloudflare, `CloudflareCodeMode.resumableLayer` keeps programs in the Durable Object's SQLite storage. A hand-written `ToolBroker` must now provide `outerCall`.
