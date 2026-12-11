---
"@systemfsoftware/agent": minor
"@systemfsoftware/agent-storage-memory": none
---

Forward `RunSettings.updates` to the durable run's accepted-update store and engine emitter, so a submission can bound or widen the per-Run accepted-update limits instead of always keeping the defaults.
