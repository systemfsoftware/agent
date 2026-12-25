import { CodeMode } from '@systemfsoftware/agent'
import { ToolExecutionClass } from '@systemfsoftware/agent/durable-step'
import { RunId, ThreadId, ToolCallId } from '@systemfsoftware/agent/identifiers'
import { CodeExecutionJournal, ResumableCodeExecutor } from '@systemfsoftware/agent/paused-program'
import { ToolBroker } from '@systemfsoftware/agent/tool-broker'
import { DurableObject } from 'cloudflare:workers'
import * as Tool from 'effect/ai/Tool'
import * as Toolkit from 'effect/ai/Toolkit'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'

import { resumableCodeExecutorLayer } from '@systemfsoftware/agent-platform-cloudflare/cloudflare-code-mode'
import { layer as programStoreLayer } from '@systemfsoftware/agent-platform-cloudflare/durable-program-store'

import {
  ChangedNames,
  LedgerCall,
  LedgerTool,
  type Pass,
  type PassResult,
  type Report,
  Scenario,
} from './resumable-program.schema'

interface WorkerEnv {
  readonly LOADER: WorkerLoader
  readonly PROGRAMS: DurableObjectNamespace<ResumableProgramObject>
}

const labelled = <const Name extends string>(name: Name) =>
  Tool.make(name, { parameters: LedgerCall, success: Schema.String })

const Read = labelled('ledger_read').annotate(ToolExecutionClass, 'readonly')
const Put = labelled('ledger_put').annotate(ToolExecutionClass, 'idempotent')
const Pay = labelled('ledger_pay')
const Close = labelled('ledger_close').annotate(ToolExecutionClass, 'idempotent')
const toolkit = Toolkit.make(Read, Put, Pay, Close)

const mode = CodeMode.resumable('run_program', {
  description: 'Use the ledger.',
  tools: { ledger: { read: Read, put: Put, pay: Pay, close: Close } },
  ends: 'ledger.close',
})

export class ResumableProgramObject extends DurableObject<WorkerEnv> {
  startsOf(): Record<string, number> {
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS starts (label TEXT PRIMARY KEY, count INTEGER NOT NULL)')

    return Object.fromEntries(
      this.ctx.storage.sql.exec<{ label: string; count: number }>('SELECT label, count FROM starts ORDER BY label')
        .toArray().map(({ label, count }) => [label, count]),
    )
  }

  /** Makes the recorded program look as if another engine build had made it. */
  upgradeEngine(): void {
    this.ctx.storage.sql.exec(
      `UPDATE code_programs SET stored = json_set(stored, '$.engine', 'an earlier build')`,
    )
  }

  recorded(): { readonly programs: number; readonly parts: number } {
    const count = (table: string) => Number(this.ctx.storage.sql.exec(`SELECT count(*) AS n FROM ${table}`).one()['n'])

    return { programs: count('code_programs'), parts: count('code_program_parts') }
  }

  async pass({ code, run, stopAt }: Pass): Promise<PassResult> {
    const { ctx, env } = this
    const changed: Array<string> = []

    const started = (label: string) =>
      Effect.promise(async () => {
        const before = this.startsOf()[label] ?? 0

        ctx.storage.sql.exec(
          'INSERT INTO starts (label, count) VALUES (?, 1) ON CONFLICT (label) DO UPDATE SET count = count + 1',
          label,
        )
        await ctx.storage.sync()
        if (label === stopAt && before === 0) {
          ctx.abort('the host stopped')
          await Effect.runPromise(Effect.never)
        }

        return `${label} done`
      })

    const handlers = toolkit.toLayer({
      ledger_read: ({ label }) => started(label),
      ledger_put: ({ label }) => Effect.tap(started(label), () => Effect.sync(() => changed.push(label))),
      ledger_pay: ({ label }) => started(label),
      ledger_close: ({ label }) => started(label),
    })

    // A host that keeps state of its own beside the program, as an application does with its draft.
    const executor = Layer.effect(
      ResumableCodeExecutor,
      Effect.map(ResumableCodeExecutor, (real) =>
        ResumableCodeExecutor.of({
          execute: Effect.fnUntraced(
            function*(request) {
              const journal = yield* CodeExecutionJournal

              const held = Option.map(journal.restored, ({ hostState }) => hostState)

              changed.push(
                ...Option.getOrElse(Option.flatMap(held, Schema.decodeUnknownOption(ChangedNames)), () => []),
              )

              return yield* real.execute(request).pipe(
                Effect.provideService(CodeExecutionJournal, {
                  ...journal,
                  pause: (pause) => journal.pause({ ...pause, hostState: [...changed] }),
                  settle: (settlement) => journal.settle({ ...settlement, hostState: [...changed] }),
                }),
              )
            },
          ),
        })),
    ).pipe(Layer.provide(resumableCodeExecutorLayer({ loader: env.LOADER, owner: 'ann' })))

    const answer = await Effect.gen(function*() {
      const handler = yield* Toolkit.make(mode.tool)
      const tools = yield* toolkit
      const results = yield* handler.handle('run_program', { code }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.provideService(ToolBroker, {
          outerCall: Effect.succeed({
            threadId: ThreadId.make('thread'),
            runId: RunId.make(run),
            toolCallId: ToolCallId.make('call'),
          }),
          openPass: () =>
            Effect.succeed({
              snapshot: Effect.succeed([]),
              invoke: ({ toolName, encodedArguments }) =>
                Effect.all([
                  Schema.decodeUnknownEffect(LedgerTool)(toolName),
                  Schema.decodeUnknownEffect(LedgerCall)(encodedArguments),
                ]).pipe(
                  Effect.flatMap(([tool, call]) => tools.handle(tool, call)),
                  Effect.flatMap(Stream.runCollect),
                  Effect.orDie,
                  Effect.map(([result]) => ({
                    _tag: 'ProgrammaticCallSuccess' as const,
                    index: 0,
                    encodedResult: result?.encodedResult,
                  })),
                ),
            }),
        }),
      )

      return yield* Schema.decodeUnknownEffect(Schema.Json)(results[0]?.encodedResult)
    }).pipe(
      Effect.provide(
        mode.handlers.pipe(
          Layer.provideMerge(handlers),
          Layer.provide(executor),
          Layer.provide(programStoreLayer(ctx.storage)),
        ),
      ),
      Effect.scoped,
      Effect.runPromise,
    )

    return { answer, changed }
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const { name, passes, upgrade } = await Effect.runPromise(
      Schema.decodeUnknownEffect(Scenario)(await request.json()),
    )
    const results: Array<Report['results'][number]> = []

    // A stub is broken once its object has stopped, so every call takes a new one.
    const object = () => env.PROGRAMS.getByName(name)

    for (const pass of passes) {
      results.push(await object().pass(pass).catch(() => 'stopped' as const))
      if (upgrade && results.length === 1) await object().upgradeEngine()
    }

    return Response.json(
      { results, starts: await object().startsOf(), recorded: await object().recorded() } satisfies Report,
    )
  },
}
