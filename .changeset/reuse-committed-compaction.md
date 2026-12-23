---
"@systemfsoftware/agent": patch
---

Reuse the compaction already committed for a resumed Turn instead of deciding it again, so recovery writes no duplicate record and does not run or charge a second summary call.
