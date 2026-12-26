---
'@systemfsoftware/agent': patch
'@systemfsoftware/agent-testing': none
---

Give the model and a Code Mode program the `message` of a Tool's declared failure when its class computes it. BEHAVIOR CHANGE: keep private data out of that message, because it now reaches the model and the stored record.
