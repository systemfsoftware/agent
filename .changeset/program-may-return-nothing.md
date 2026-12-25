---
'@systemfsoftware/agent-platform-cloudflare': patch
'@systemfsoftware/agent-platform-bun': patch
'@systemfsoftware/agent-testing': patch
---

Complete a Code Mode program that returns nothing with `null`, and keep its logs.

BEHAVIOR CHANGE: such a program no longer fails with `non-json-result`. A host that must have a value
should check for `null`.
