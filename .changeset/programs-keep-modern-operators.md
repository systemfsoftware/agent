---
'@systemfsoftware/agent-platform-cloudflare': patch
'@systemfsoftware/agent-testing': patch
---

Run a Code Mode program that uses `?.` or `??`. On Cloudflare such a program failed with "The program must return a JSON value" before its first call.
