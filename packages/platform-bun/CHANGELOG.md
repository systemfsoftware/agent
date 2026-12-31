# @systemfsoftware/agent-platform-bun

## 0.1.22

Updated dependency @systemfsoftware/agent to 0.19.1

## 0.1.21

Updated dependency @systemfsoftware/agent to 0.19.0

## 0.1.20

Updated dependency @systemfsoftware/agent to 0.18.1

## 0.1.19

Updated dependency @systemfsoftware/agent to 0.18.0

## 0.1.18

Updated dependency @systemfsoftware/agent to 0.17.0

## 0.1.17

Updated dependency @systemfsoftware/agent to 0.16.1

## 0.1.16

A Code Mode program can call a method without an argument, such as `workspace.check()`: the method receives an empty object. On Cloudflare that call ended the program with "The host-call-argument limit was exceeded (0 bytes observed)". An argument that is not JSON is now an error the program can catch there too, as it already was in the other executors.

## 0.1.15

Updated dependency @systemfsoftware/agent to 0.16.0

## 0.1.14

Updated dependency @systemfsoftware/agent to 0.15.0

## 0.1.13

Updated dependency @systemfsoftware/agent to 0.14.0

## 0.1.12

Complete a Code Mode program that returns nothing with `null`, and keep its logs.

BEHAVIOR CHANGE: such a program no longer fails with `non-json-result`. A host that must have a value
should check for `null`.

## 0.1.11

Updated dependency @systemfsoftware/agent to 0.13.3

## 0.1.10

Updated dependency @systemfsoftware/agent to 0.13.2

## 0.1.9

Updated dependency @systemfsoftware/agent to 0.13.1

## 0.1.8

Updated dependency @systemfsoftware/agent to 0.13.0

## 0.1.7

Updated dependency @systemfsoftware/agent to 0.12.0

## 0.1.6

Updated dependency @systemfsoftware/agent to 0.11.0

## 0.1.5

Updated dependency @systemfsoftware/agent to 0.10.1

## 0.1.4

Updated dependency @systemfsoftware/agent to 0.10.0

## 0.1.3

Updated dependency @systemfsoftware/agent to 0.9.0

## 0.1.2

Updated dependency @systemfsoftware/agent to 0.8.1

## 0.1.1

Updated dependency @systemfsoftware/agent to 0.8.0

## 0.1.0

Add `microVmCodeExecutorLayer` to a Bun platform package: each pass runs model-written JavaScript on Bun in a fresh hardware-isolated microVM whose network device is disabled before boot, so `NetworkDisabled` is enforced by the isolation boundary. Inside the guest the workload runs as an unprivileged user on a read-only root with one writable scratch directory, receives no host environment or credentials, and reads only host directories mounted read-only through `readOnlyMounts`. A host without hardware virtualization fails the pass with `CodeExecutorStartError`, while `NetworkAllowlist`, `cpuMillis`, and a namespace named `console` are refused with `CodeExecutorUnsupportedError`.

```ts
import { microVmCodeExecutorLayer } from '@systemfsoftware/agent-platform-bun/code-executor'
```
