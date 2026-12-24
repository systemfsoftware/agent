---
"@systemfsoftware/agent": patch
---

Keep a durable Run going when Code Mode refuses a program. The refusal now reaches the model with its syntax error instead of ending the Attempt with `OwnershipLost`.
