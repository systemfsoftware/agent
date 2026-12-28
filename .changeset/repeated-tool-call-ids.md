---
'@systemfsoftware/agent': patch
'@systemfsoftware/agent-storage-memory': none
'@systemfsoftware/agent-testing': none
---

Run a Tool Call whose ID the provider already used earlier in the Run. The call gets an ID of its own instead of failing the Run with "Tool Call identity is reused within a Run".
