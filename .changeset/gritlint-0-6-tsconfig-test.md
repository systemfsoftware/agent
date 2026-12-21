---
"@systemfsoftware/agent": none
"@systemfsoftware/agent-ai-decision": none
"@systemfsoftware/agent-platform-bun": none
"@systemfsoftware/agent-platform-cloudflare": none
"@systemfsoftware/agent-platform-node": none
"@systemfsoftware/agent-pr-review": none
"@systemfsoftware/agent-storage-cloudflare": none
"@systemfsoftware/agent-storage-memory": none
"@systemfsoftware/agent-storage-postgres": none
"@systemfsoftware/agent-storage-sql": none
"@systemfsoftware/agent-storage-sqlite": none
"@systemfsoftware/agent-testing": none
---

Test projects stop emitting declarations, as gritlint 0.6's `tsconfig-roles` requires: `composite`, `declaration` and `emitDeclarationOnly` are false in every test tsconfig, with `rootDir` pinned so `tsc -b` keeps its output layout. Published code is unchanged.
