---
"@systemfsoftware/agent": patch
---

Cap provider usage parts that exceed their reported totals before decoding, so a completed model response with contradictory usage does not fail the Run.
