import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import { expect, layer } from '@effect/vitest'
import { MemorySubmissionLedgerLive } from '@systemfsoftware/agent-storage-memory/memory-submission-ledger'
import { MemoryThreadStoreLive } from '@systemfsoftware/agent-storage-memory/memory-thread-store'
import { inProcessCodeExecutorLayer } from '@systemfsoftware/agent-testing/code-executor-substitute'
import * as Agent from '@systemfsoftware/agent/agent'
import * as AgentRuntime from '@systemfsoftware/agent/agent-runtime'
import { CodeExecutionLimits } from '@systemfsoftware/agent/code-executor'
import * as CodeMode from '@systemfsoftware/agent/code-mode'
import { DurableAgentRuntime, DurableRuntimeConfig } from '@systemfsoftware/agent/durable-agent-runtime'
import { DurableRuntimeFailpoint } from '@systemfsoftware/agent/durable-failpoint'
import * as DurableStep from '@systemfsoftware/agent/durable-step'
import { ThreadId } from '@systemfsoftware/agent/identifiers'
import { DefinitionDigests, DeploymentId, Digest, ProducerId } from '@systemfsoftware/agent/records'
import { RunContextPreparationPassthrough } from '@systemfsoftware/agent/run-options'
import { layer as runStorageLayer } from '@systemfsoftware/agent/run-storage'
import { IdempotencyKey, Principal } from '@systemfsoftware/agent/submission-ledger'
import { ThreadHistory } from '@systemfsoftware/agent/thread-history'
import { ToolReconciler } from '@systemfsoftware/agent/tool-reconciler'
import { WakeScheduler } from '@systemfsoftware/agent/wake-scheduler'
import * as LanguageModel from 'effect/ai/LanguageModel'
import * as Model from 'effect/ai/Model'
import type * as Response from 'effect/ai/Response'
import * as Tool from 'effect/ai/Tool'
import * as Toolkit from 'effect/ai/Toolkit'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'

class WriteFailure extends Schema.TaggedError<WriteFailure>()('WriteFailure', {
  id: Schema.optionalKey(Schema.Int),
}) {
  override get message(): string {
    return `record ${this.id} is locked: write another`
  }
}

const Write = Tool.make('write', {
  parameters: Schema.Struct({ id: Schema.Int }),
  success: Schema.Int,
  failure: WriteFailure,
  failureMode: 'return',
})

const scenario = (
  code: string,
  handler: (id: number) => Effect.Effect<number, WriteFailure>,
  options: { readonly wallMillis?: number; readonly write?: typeof Write } = {},
) => {
  const reports: Array<CodeMode.CodeModePassReport> = []
  const results: Array<unknown> = []

  const mode = CodeMode.make('run_code', {
    description: 'Write the selected records',
    tools: { tools: { write: options.write ?? Write } },
    limits: CodeExecutionLimits.make({
      maxSourceBytes: 16_384,
      maxWallTime: Duration.millis(options.wallMillis ?? 2_000),
      maxLogBytes: 1_024,
      maxResultBytes: 16_384,
      maxHostCalls: 16,
      maxHostCallArgumentBytes: 1_024,
      maxHostCallResultBytes: 1_024,
      maxHostCallConcurrency: 2,
    }),
    onPassExit: (report) =>
      Effect.sync(() => {
        reports.push(report)
      }),
  })

  const definition = Agent.make('writes', {
    input: Schema.String,
    output: Schema.String,
    instructions: 'Run the program then finish.',
    toolkit: Toolkit.make(mode.tool),
    policy: { maxTurns: 2, maxToolCalls: 20, maxDuration: '5 seconds', toolConcurrency: 1 },
  })

  const usage = { inputTokens: {}, outputTokens: {} }

  const model = Model.make(
    'scripted',
    'writes',
    Layer.effect(
      LanguageModel.LanguageModel,
      Effect.gen(function*() {
        let turn = 0

        return yield* LanguageModel.make({
          generateText: () => Effect.succeed([]),
          streamText: ({ prompt }) =>
            Stream.unwrap(
              Effect.sync(() => {
                results.push(
                  ...prompt.content
                    .filter((m) => m.role === 'tool')
                    .flatMap((m) => m.content)
                    .filter((p) => p.type === 'tool-result')
                    .map((p) => p.result),
                )

                const parts: ReadonlyArray<Response.StreamPartEncoded> = turn++ === 0
                  ? [
                    { type: 'tool-call', id: 'program', name: 'run_code', params: { code } },
                    { type: 'finish', reason: 'tool-calls', usage },
                  ]
                  : [
                    { type: 'text-start', id: 'answer' },
                    { type: 'text-delta', id: 'answer', delta: '"done"' },
                    { type: 'text-end', id: 'answer' },
                    { type: 'finish', reason: 'stop', usage },
                  ]

                return Stream.fromIterable(parts)
              }),
            ),
        })
      }),
    ),
  )

  const handlers = mode.handlers.pipe(
    Layer.provide([
      Toolkit.make(Write).toLayer({ write: ({ id }) => handler(id) }),
      inProcessCodeExecutorLayer,
    ]),
  )

  const agent = Agent.withModel(definition, model)

  return {
    reports,
    results,
    agent,
    handlers,
    run: AgentRuntime.run(agent, 'go').pipe(Effect.provide(handlers), Effect.scoped),
  }
}

layer(Layer.mergeAll(ThreadHistory.layer, RunContextPreparationPassthrough), {
  excludeTestServices: true,
})('Code Mode writes and concurrency', (it) => {
  it.effect('reports completed writes, declared failures, and interrupted siblings', () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      let finalized = false

      const test = scenario(
        `async () => {
      await tools.write({ id: 0 });
      return await Promise.all([tools.write({ id: 1 }), tools.write({ id: 2 })]);
    }`,
        (id) =>
          id === 0
            ? Effect.succeed(id)
            : id === 1
            ? Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Effect.sync(() => {
                  finalized = true
                }),
              ),
            )
            : Deferred.await(started).pipe(Effect.andThen(Effect.fail(WriteFailure.make({})))),
      )

      yield* test.run
      expect(finalized).toBe(true)
      expect(test.reports[0]?.status).toBe('failed')
      expect(test.reports[0]?.calls.map((call) => call.status)).toEqual(
        expect.arrayContaining(['succeeded', 'uncertain', 'failed']),
      )
      expect(test.results[0]).toMatchObject({
        _tag: 'CodeModeFailure',
        calls: test.reports[0]?.calls,
        omittedCalls: 0,
      })
    }))

  it.effect.each([
    {
      write: Write.annotate(DurableStep.ToolFailureMessage, true),
      caught: { _tag: 'WriteFailure', id: 1, message: 'record 1 is locked: write another' },
    },
    { write: Write, caught: { _tag: 'WriteFailure', id: 1 } },
  ])(
    'gives the program what a failure says only when its Tool is annotated for it',
    ({ write, caught }) =>
      Effect.gen(function*() {
        const test = scenario(
          `async () => {
      try { return await tools.write({ id: 1 }) } catch (refused) { return refused }
    }`,
          (id) => Effect.fail(WriteFailure.make({ id })),
          { write },
        )

        yield* test.run
        expect(test.results[0]).toEqual({ result: caught, logs: [] })
      }),
  )

  it.effect('reports timeout without replaying or claiming a started write failed', () =>
    Effect.gen(function*() {
      let starts = 0

      const test = scenario(
        `async () => await tools.write({ id: 1 })`,
        () =>
          Effect.sync(() => {
            starts++
          }).pipe(Effect.andThen(Effect.never)),
        { wallMillis: 30 },
      )

      yield* test.run
      expect(starts).toBe(1)
      expect(test.results[0]).toMatchObject({
        errorTag: 'CodeExecutionTimeoutError',
        calls: [{ status: 'uncertain' }],
      })
    }))
  it.effect('does not replay a program interrupted after a write under durable recovery', () =>
    Effect.gen(function*() {
      let writes = 0

      const test = scenario(
        `async () => {
      await tools.write({ id: 0 });
      return await tools.write({ id: 1 });
    }`,
        (id) => (id === 0 ? Effect.sync(() => ++writes) : Effect.interrupt),
      )

      const runtimeLayer = DurableAgentRuntime.layer.pipe(
        Layer.provide(runStorageLayer),
        Layer.provideMerge(
          Layer.mergeAll(
            MemorySubmissionLedgerLive.pipe(Layer.provideMerge(MemoryThreadStoreLive)),
            WakeScheduler.layerNoop,
            DurableRuntimeFailpoint.layer,
            ToolReconciler.uncertain,
            DurableRuntimeConfig.layer({
              deploymentId: DeploymentId.make('code-mode'),
              producerId: ProducerId.make('code-mode'),
            }),
          ),
        ),
        Layer.provide(NodeCrypto.layer),
      )

      yield* Effect.gen(function*() {
        const runtime = yield* DurableAgentRuntime
        const threadId = ThreadId.make('interrupted-writes')
        const digest = Digest.make('a'.repeat(64))

        const receipt = yield* runtime.submit(test.agent, 'go', {
          threadId,
          principal: Principal.make('test'),
          idempotencyKey: IdempotencyKey.make('write'),
          definitions: DefinitionDigests.make({ agent: digest, model: digest, tools: digest }),
        })

        const killed = yield* runtime
          .processThread(test.agent, threadId)
          .pipe(Effect.provide(test.handlers), Effect.exit)

        expect(Exit.isFailure(killed)).toBe(true)
        expect(writes).toBe(1)
        const reports = (yield* runtime.runRecovery()).reports

        expect(
          reports.find((report) => report.submissionId === receipt.submissionId)?.decision._tag,
        ).toBe('MarkUnknown')
        yield* runtime.processThread(test.agent, threadId).pipe(Effect.provide(test.handlers))
        expect(writes).toBe(1)
      }).pipe(Effect.provide(runtimeLayer), Effect.scoped)
    }))
})
