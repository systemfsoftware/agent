---
'@systemfsoftware/agent': minor
'@systemfsoftware/agent-platform-cloudflare': minor
'@systemfsoftware/agent-platform-node': minor
'@systemfsoftware/agent-testing': none
---

Add `replyCorrection` to `AgentPolicy`, so a reply that reached its output limit, held broken arguments, named an unknown Tool, wrote a Tool Call as text or repeated its reasoning is answered with what was wrong instead of failing the Run, and add `replyCorrectionObserverLayer` to report each one. A complete Tool Call now runs whatever finish reason came with it, except `length`.
