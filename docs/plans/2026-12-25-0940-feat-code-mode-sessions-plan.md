# Code Mode that pauses and resumes on one interpreter Worker

## Problem

Code Mode loads every program as a new Dynamic Worker. Cloudflare bills each new Worker code at
$0.002 a day, so an agent that writes fourteen short programs pays for fourteen Workers. One RPC
stays open for the whole program, so an eviction loses the program and leaves its effects unknown.
Each program starts empty, so a value one program computed is fetched or printed again for the next.

## Design

The model has one tool, `execute_typescript`. Each call runs one program in its own QuickJS machine.

```text
Durable Object (owns all state)             Interpreter Worker (one per owner, keeps nothing)
  saved machine + call log in SQLite ─step─▶  restore, run until it finishes or waits on the host
  runs the tool handlers             ◀─yield─ saved machine + the calls it waits for
```

1. **One paid Worker per owner.** The interpreter's code never changes between programs, so it is
   loaded with `loader.get(engine digest + owner)`. Programs, namespaces and limits arrive as
   arguments. It has no network, bindings or secrets. Two owners never share a Worker.
2. **The machine stops at each host call.** It runs until every promise waits on the host, then
   returns its saved memory and the waiting calls. `Promise.all` gives one batch. No RPC stays open
   while a tool runs.
3. **Save before acting.** The host writes the saved machine and its calls to SQLite in one
   transaction before it starts any of them. After an eviction it restores that machine. The
   program is never replayed, so it may use the clock, random numbers and `Promise.all` freely.
4. **A write that cannot be repeated safely starts at most once.** A call is `pending`, then
   `running`, then settled, under one durable id. After a crash, reads run again. A write left
   `running` starts again only when its tool declares that it accepts the id as an idempotency key;
   otherwise the program receives a typed `uncertain` failure.
   The program continues as soon as any waiting call settles. The start of a call that may run again
   is not recorded, because after a crash it is the same as one that waits.
5. **File and record changes wait.** A program reads its own changes, and so do the tools it calls.
   They become real when the program finishes, and are dropped when it fails, times out or is
   aborted. A host that holds them must save them in the same transaction as the machine (point 3):
   held only in memory, a crash would resume the program without its own earlier writes. The host
   wraps the program's journal and adds its own state to each record.
6. **A tool can end the run.** `ends` names one method. When it succeeds the host stops the program
   and marks the result, and the Agent's `completion` accepts only that result through `completes`.
   A program that ends nothing returns to the model. When the method refuses, the program receives
   the reasons and continues. It runs alone in its program, so none of the program's changes is in
   flight when it commits. The Agent may call other tools beside the program, once per batch: they
   settle first, and a failed one does not undo a finished Run. The
   executor needs no part of this: the host decides, so every adapter behaves the same.
7. **Kept values have names.** `keep.put('markets', rows)` stores JSON for later programs in the
   same run. A result over its budget is already saved whole, and the model sees its id, size and a
   preview; `keep.get` takes that id as a name. No second tool reads long results. The two methods are
   ordinary Tools over a storage port, so an application chooses whether to offer them.
   A value outlives a crash and is never visible to another run or Thread.
8. **Questions to a person stay outside.** They end the turn. An answer may take days, outlive the
   engine, or change the task.
9. **An engine upgrade fails in-flight programs at once.** A saved machine restores only on the
   build that made it. The program fails with `EngineUpgraded`, its waiting changes are dropped,
   and its call log and all kept values remain.
10. **Limits.** A memory limit and an interrupt handler inside QuickJS, a platform CPU limit outside
    it, and byte budgets for source, logs, arguments, results and the saved machine.

This replaces the executor that loads each program as a module and the one-RPC `execute` port. Both
are deleted. The Bun and test adapters move to the new port.

11. **No return is `null`.** A program that only logs or writes has finished. It completes with
    `null` and keeps its logs and changes. A function or a cyclic object is still refused, because
    there the program meant to answer and could not.

12. **A program runs as it is written.** Only type annotations are removed. Operators such as `?.` and
    `??` reach the interpreter unchanged, because helper code added before the program would run in its
    place.

13. **Resuming is a separate definition.** `CodeMode.resumable` needs a `ResumableCodeExecutor` and a
    `ProgramStore`, so an executor that cannot save programs does not compile there. Its Tool is
    `idempotent`: running it again either restores the program or starts one that had done nothing.
    A finished program keeps only its answer, which a second attempt returns without running. After
    five restores the program fails, so one that stops its host cannot do so without end. The first
    program of a Run removes the programs of earlier Runs in its Thread.

## Types

The outcomes of a step are separate types: `Finished`, `Waiting` (at least one call) and `Refused`.
The outcomes of a call are `Returned`, `Failed`, `Uncertain` and `RunEnded`. Only `Waiting` carries
a saved machine, so a finished or ended program cannot be resumed.

## Proof decision

Proved in Bend: for every sequence of steps, crashes and recoveries, no call is lost or settled
twice, and a write that is not idempotent starts at most once. The core is the transition function
over the call log, and the host's code for a crash is written by hand to match it. SQLite and the
network are outside the proof; crash tests cover them.

## Not included

- Saved model-written programs. They need review and upkeep, nothing uses them yet, and they can be
  added later without changing this runtime.
- One interpreter for several owners. It would save at most $0.002 per owner per day and leave
  QuickJS as the only wall between two people's data.

## Measured

`quickjs-wasi` 3.10.0. The first four rows are Node; the last is a local Workers runtime.

| Check                                                        | Result                                                 |
| ------------------------------------------------------------ | ------------------------------------------------------ |
| Create a machine                                             | 1.3 ms                                                 |
| Save one that holds 3,000 records and waits on a call        | 0.8 ms, 2.1 MB; 267 KB after gzip, which takes 8 ms    |
| Restore it                                                   | 2.8 ms, and the program finished with the right answer |
| Loop of five million steps                                   | 388 ms, against 27 ms in V8                            |
| 14 programs for one owner, then a restore in a second Worker | 1 Worker load, right answer, network refused           |

Slow loops are the cost of this design; heavy computation belongs in a host tool. Cloudflare's CPU
limits and bill are not measured yet.

The type definitions accept a compiled `WebAssembly.Module` in `modules`, but the local runtime
refuses it. The interpreter must be passed as bytes, which the API reference documents.

## Prior art

| Source                                                                                        | Taken                                                                              | Changed                                                                                                                         |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| [Cloudflare Code Mode](https://developers.cloudflare.com/agents/tools/codemode/how-it-works/) | Durable call log                                                                   | It loads a Worker for each pass and replays from the top, so parallel calls can break a pause. A saved machine needs no replay. |
| [Workflow SDK on QuickJS](https://workflow-sdk.dev/docs/advanced/quickjs-runtime)             | Saving the machine while it waits                                                  | Its event log stays the source of truth. Here the machine is saved with each batch of calls, so there is nothing to replay.     |
| [Monty](https://pydantic.dev/docs/monty/concepts/snapshots)                                   | Pausing at each host call                                                          | It runs Python; this runs TypeScript.                                                                                           |
| [I-PTC, UC Berkeley](https://www2.eecs.berkeley.edu/Pubs/TechRpts/2026/EECS-2026-176.pdf)     | State between programs raised task success and cut tokens                          | It keeps every variable. Here the program names what to keep, so it survives upgrades.                                          |
| [Pydantic AI benchmarks](https://pydantic.dev/models/codemode/)                               | One code tool: mean score 75.4 to 81.9, cost per task down 29% on 35 closed models | One run per task, so single-model rows are noisy.                                                                               |
| [Anthropic](https://www.anthropic.com/engineering/code-execution-with-mcp)                    | Intermediate results stay out of the model's context                               |                                                                                                                                 |

## Done when

- The conformance suite passes on Cloudflare, Bun and the test adapter.
- Crash tests stop the host at each point between saving a call and delivering its result, and see
  each non-idempotent write at most once.
- A recorded set of real programs gives the same results as the old executor on a deployed Dynamic
  Worker, with the 99th-percentile saved size and CPU time reported.
- One owner running fourteen programs adds one to `distinctDynamicWorkerCount`.
- An escape test finds no network, binding or other owner's data inside the interpreter.
