---
'@systemfsoftware/agent-platform-cloudflare': minor
---

Run Code Mode programs in QuickJS inside one Dynamic Worker per owner, so new programs no longer load new billed Workers. `dynamicWorkerCodeExecutorLayer` now requires `owner`, and programs no longer have V8-only globals such as `setTimeout`, `URL`, and `Intl`.
