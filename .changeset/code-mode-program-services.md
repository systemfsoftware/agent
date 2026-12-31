---
'@systemfsoftware/agent': minor
---

Let Code Mode definitions declare services their executor supplies to every program, keeping those services out of the handler layer's requirements and requiring the matching executor service key.

BEHAVIOR CHANGE (breaking): `CodeExecutor`, `ResumableCodeExecutor` and `CodeExecutionHost` are service keys instead of classes. Type-only imports and `Layer.succeed`/`Effect.service` usage keep compiling, but `extends` and `instanceof` on these exports no longer compile. Use `codeExecutor<Services>()`, `resumableCodeExecutor<Services>()` or `codeExecutionHost<Services>()` with the new `CodeExecutorService`, `ResumableCodeExecutorService` and `CodeExecutionHostService` interfaces.
