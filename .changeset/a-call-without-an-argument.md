---
'@systemfsoftware/agent-platform-bun': patch
'@systemfsoftware/agent-platform-cloudflare': patch
'@systemfsoftware/agent-testing': patch
---

A Code Mode program can call a method without an argument, such as `workspace.check()`: the method receives an empty object. On Cloudflare that call ended the program with "The host-call-argument limit was exceeded (0 bytes observed)". An argument that is not JSON is now an error the program can catch there too, as it already was in the other executors.
