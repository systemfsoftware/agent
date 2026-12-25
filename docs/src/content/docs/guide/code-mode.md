---
title: Code Mode
description: Let a model compose a bounded JavaScript program over explicitly allowed tools.
---

Code Mode lets the model write one program that calls several application tools, transforms their
results, and returns compact JSON. It is useful when intermediate data needs computation but does
not need another model turn. Your host fixes the callable methods and their authority.

## Build an analyst

```ts twoslash
import { CodeMode } from '@systemfsoftware/agent'
import { Schema } from 'effect'
import { Tool } from 'effect/ai'

const Sales = Tool.make('read_sales', {
  parameters: Schema.Struct({ region: Schema.String }),
  success: Schema.Array(Schema.Number),
})

const Analyze = CodeMode.make('analyze', {
  description: 'Read regional sales and calculate a summary.',
  tools: { sales: { read: Sales } },
})
```

Give the Agent `Analyze.tool` and provide `Analyze.handlers`, the selected tool handlers, and a
`CodeExecutor`. The generated program can call `sales.read`; it cannot discover arbitrary host
services. Handlers still authorize the specific account or dataset being accessed.

## End a Run from inside a program

Name the method that finishes the work in `ends`, and let the Agent complete on it:

```ts
const Build = CodeMode.make('build', {
  description: 'Build the page, then publish it.',
  tools: { files: { write: Write }, page: { publish: Publish } },
  ends: 'page.publish',
})

const completion = {
  tool: 'build',
  completes: ({ result }) => result.endedBy === 'page.publish',
  project: ({ result }) => result.result,
}
```

When `page.publish` succeeds, the program stops there and its result ends the Run, with no further
model turn. When it fails, the program receives the failure and can correct the work and publish
again. Any other program returns to the model as usual. The host sets `endedBy`; a program cannot.

The ending method runs alone. It is refused while another call of the program runs, and other calls
are refused while it runs. Logs written before it are not returned. Its time counts toward
`maxWallTime`.

## Keep values between programs

A later program does not see the variables of an earlier one. List `KeptValues.methods` as a
namespace, so a program can keep a JSON value under a name instead of returning it to the model:

```ts
import { KeptValues } from '@systemfsoftware/agent'

const Analyze = CodeMode.make('analyze', {
  description: 'Read regional sales and calculate a summary.',
  tools: { sales: { read: Sales }, keep: KeptValues.methods },
})
```

```js
;(async () => keep.put({ name: 'north', value: await sales.read({ region: 'north' }) })) // a later program
;(async () => (await keep.get({ name: 'north' })).length)
```

Provide `KeptValues.layer` with the other selected handlers, over a `KeptValueStore`. Cloudflare hosts
can use `R2KeptValues.layer({ bucket, threadId })` from
`@systemfsoftware/agent-platform-cloudflare/r2-kept-values`. A value belongs to one Run, survives a
crash, and may have up to 8 MiB; the program's own argument and result limits also apply. The host owns
retention and cleanup.

With `R2ToolResultStorage` on the same bucket, `keep.get({ name: fullResultId })` answers the whole of
a truncated Tool result, so `read_tool_result` is not needed.

## Continue a program after a crash

A program made with `CodeMode.make` is lost when its host stops. `CodeMode.resumable` takes the same
options and records the program instead, so the next attempt of the Run continues it:

```ts
import { CodeMode } from '@systemfsoftware/agent'
import { CloudflareCodeMode } from '@systemfsoftware/agent-platform-cloudflare/cloudflare-code-mode'

const Analyze = CodeMode.resumable('analyze', {
  description: 'Read regional sales and calculate a summary.',
  tools: { sales: { read: Sales } },
})

const handlers = CloudflareCodeMode.resumableLayer(Analyze, {
  loader: env.LOADER,
  owner: tenantId,
  storage: ctx.storage,
  handlers: salesHandlers,
})
```

`storage` is that of the SQLite-backed Durable Object that runs the Agent. Before the host starts any
call, it saves the program's memory and the calls it waits for in one transaction. After a crash the
program continues from that point with its variables. It is never replayed from the top.

The execution class of each method decides what happens to a call that was cut off:

| Method's `ToolExecutionClass` | After a crash                                                             |
| ----------------------------- | ------------------------------------------------------------------------- |
| `readonly` or `idempotent`    | The call runs again.                                                      |
| `uncertain`, or no annotation | The call does not run again. The program receives `CallOutcomeUncertain`. |

A finished program answers again without running. A program that was stopped more than five times
fails with `CodeExecutionInterrupted`. One recorded by another build of the engine fails with
`CodeEngineUpgradedError`; calls it finished stay done.

A host that holds state beside the program, such as unsaved files, can wrap `ResumableCodeExecutor`
and add `hostState` to what `CodeExecutionJournal` records. It is saved in the same transactions, and
`restored` gives it back. Other hosts can provide their own `ProgramStore`; an executor that cannot
save its programs does not satisfy `CodeMode.resumable`.

## Program results and limits

The program is one async function expression. It returns JSON, or `null` when it returns nothing. Type
annotations are removed, and everything else runs as it is written, `?.` and `??` included.
Namespace methods return Promises;
use `await` for dependencies and bounded executor concurrency for independent calls. Logs and the
result share a model-visible byte budget. Source, time, host-call count, concurrency, and payloads
have separate limits. Inner calls also count toward the Agent's tool-call budget.

On Cloudflare, every pass runs under a platform CPU limit: `limits.cpuMillis`, or the pass's
`maxWallTime` (at most five minutes) when you leave it unset. When a Run is aborted or a pass times
out, the pass stops serving host calls at once; this limit is what ends a program still computing
in its isolate.

Arguments are Schema-validated before handlers start. Calls requiring additional approval fail
closed inside the program; obtain approval through an appropriate outer workflow.

## Partial outcomes

Writes are not transactional. A failed program can leave successful writes behind. Failure reports
classify calls as succeeded, failed, uncertain, or not started; omitted evidence does not mean a
call never ran. The model receives the diagnostic and can write a corrected, smaller program on
the next turn. A failed program never runs again by itself. Put task continuation and recovery
policy in the Agent's instructions; reconcile partial effects before retrying writes.

The outer tool of `CodeMode.make` is always `uncertain`, even if its allowlisted tools are readonly:
an unfinished program cannot be continued. The tool of `CodeMode.resumable` is `idempotent`.
Host `onPassExit` reports are ephemeral and do not survive process loss.

## Run generated code on Cloudflare

`dynamicWorkerCodeExecutorLayer` supplies an executor through a Worker Loader binding:

```ts
import { dynamicWorkerCodeExecutorLayer } from '@systemfsoftware/agent-platform-cloudflare/cloudflare-code-mode'

const executor = dynamicWorkerCodeExecutorLayer({ loader: env.LOADER, owner: tenantId })
```

Programs run in QuickJS inside one Dynamic Worker per `owner`. Cloudflare bills each distinct
Dynamic Worker once a day, so an owner's programs share one charge however many there are. Set
`owner` to the user or tenant the programs act for: programs of different owners never share a
Worker. The Worker has ambient network disabled and no application bindings, secrets, filesystem,
or environment, and each program gets a new QuickJS machine. A program's only authority is its
allowlisted tools.

When a program waits for its tools, the interpreter returns the saved program and the calls it
waits for. No Worker request stays open while a tool runs, and the program continues as soon as one
of its calls settles. A program that returns without awaiting a call fails, because that call never
ran.

Programs have the standard ECMAScript built-ins and `console`. They do not have `setTimeout`,
`fetch`, `URL`, `TextEncoder`, `structuredClone`, or `Intl`. QuickJS interprets code, so a long
calculation runs roughly ten times slower than in V8; do heavy computation in a tool. A program may
use 24 MiB of memory. `cpuMillis` in the request's limits is measured by counting work, so treat it
as approximate; `cpuMillis` in the layer options is the platform's own hard limit for one step.

The [Cloudflare application](https://github.com/systemfsoftware/agent/tree/main/examples/travel-planner)
provides runnable deployment setup; Code Mode additionally needs a Worker Loader binding.
Use `ToolDiscovery` with `includeDeclarations: false` when method documentation is too large to
send on every request. This skips declaration generation until `Analyze.declarations` is read or
`Analyze.describe(["sales.read"])` requests selected methods. Unsupported documentation schemas
fail when rendered; invocation still validates the original Tool schemas. Discovery respects the
host's current visibility policy.
