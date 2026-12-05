---
"@systemfsoftware/agent-platform-node": patch
---

Add `microVmCodeExecutorLayer` to the Node platform package: each pass runs in a fresh hardware-isolated microVM whose network device is disabled before boot, so `NetworkDisabled` is enforced by the isolation boundary. Inside the guest the workload runs as an unprivileged user on a read-only root with one writable scratch directory, receives no host environment or credentials, and reads only host directories mounted read-only through `readOnlyMounts`. A host without hardware virtualization fails the pass with `CodeExecutorStartError`, while `NetworkAllowlist`, `cpuMillis`, and a namespace named `console` are refused with `CodeExecutorUnsupportedError`.

```ts
import { microVmCodeExecutorLayer } from '@systemfsoftware/agent-platform-node/node-code-executor'
```
