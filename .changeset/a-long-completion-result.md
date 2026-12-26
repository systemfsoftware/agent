---
'@systemfsoftware/agent': patch
---

A Tool that ends the Run only sometimes, such as a Code Mode tool with `completes`, can return a result longer than `toolResultBounds`. The Run failed with "Completion Tool result failed canonical decoding: Missing key", because the completion was judged on the cut result. It is now judged on the whole one, read back from `ToolResultStorage`. When the host kept no copy, the Run goes on, and a copy that cannot be read is an error that says so.
