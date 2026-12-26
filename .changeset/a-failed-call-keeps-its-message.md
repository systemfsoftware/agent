---
'@systemfsoftware/agent': patch
---

When a Tool answers its declared failure, the model and a Code Mode program now receive the failure's `message` beside its fields, also when the class computes it. Before, a message written as a getter was dropped, so a program caught only the fields. A failure that declares its own `message` field is unchanged.
