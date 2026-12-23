import { expect, it, layer } from '@effect/vitest'
import * as Agent from '@systemfsoftware/agent/agent'
import { ModelProtocolError } from '@systemfsoftware/agent/agent-error'
import { AgentPolicy, CompactionPolicy } from '@systemfsoftware/agent/agent-policy'
import * as AgentRuntime from '@systemfsoftware/agent/agent-runtime'
import { makeUsageBudget, UsageBudgetLimits } from '@systemfsoftware/agent/budget'
import { CodeExecutionResult, CodeExecutor, CodeSourceError } from '@systemfsoftware/agent/code-executor'
import * as CodeMode from '@systemfsoftware/agent/code-mode'
import { ContextCompactor } from '@systemfsoftware/agent/context-compactor'
import { ToolExecutionClass } from '@systemfsoftware/agent/durable-step'
import { retryableOf } from '@systemfsoftware/agent/failure-diagnostic'
import { IdGenerator } from '@systemfsoftware/agent/id-generator'
import {
  AttemptId,
  ReceiptId,
  RunId,
  SettlementId,
  SubmissionId,
  ThreadId,
  TurnId,
} from '@systemfsoftware/agent/identifiers'
import {
  BatchId,
  CanonicalBatch,
  CanonicalSequence,
  DeploymentId,
  ProducerId,
  RecordEnvelope,
  RecordId,
  SubmissionSettled,
  SubmissionSettledRecord,
} from '@systemfsoftware/agent/records'
import { type RunEvent } from '@systemfsoftware/agent/run-event'
import { toRunBudgetHook } from '@systemfsoftware/agent/run-hooks'
import { make as makeRunStorage, RunStorage, StorageOwner } from '@systemfsoftware/agent/run-storage'
import { SandboxImplementation } from '@systemfsoftware/agent/sandbox'
import {
  SettlementPublication,
  SettlementPublicationResult,
  SettlementPublisher,
} from '@systemfsoftware/agent/settlement-publisher'
import { Claim, ClaimRequest, SubmissionLedger } from '@systemfsoftware/agent/submission-ledger'
import { AppendRequest, CommitBatch, ThreadStore, ThreadTail } from '@systemfsoftware/agent/thread-store'
import * as AiError from 'effect/ai/AiError'
import * as LanguageModel from 'effect/ai/LanguageModel'
import * as Model from 'effect/ai/Model'
import type * as Prompt from 'effect/ai/Prompt'
import type * as Response from 'effect/ai/Response'
import * as Tool from 'effect/ai/Tool'
import * as Toolkit from 'effect/ai/Toolkit'
import * as Cause from 'effect/Cause'
import * as DateTime from 'effect/DateTime'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as ErrorReporter from 'effect/ErrorReporter'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as Option from 'effect/Option'
import * as Ref from 'effect/Ref'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import * as Tracer from 'effect/Tracer'

import * as EngineRuntime from '../../src/engine/internal/agent-runtime'
import { RunContextPreparationPassthrough } from '../../src/engine/RunOptions'
import { ThreadHistory } from '../../src/engine/ThreadHistory'

let threadSequence = 0

const usage = {
  inputTokens: {},
  outputTokens: {},
}

const identifiers = Layer.succeed(IdGenerator, {
  nextThreadId: Effect.suspend(() => Schema.decodeEffect(ThreadId)(`thread-1-${++threadSequence}`).pipe(Effect.orDie)),
  nextRunId: Effect.succeed(Schema.decodeSync(RunId)('run-1')),
  nextTurnId: Effect.succeed(Schema.decodeSync(TurnId)('turn-1')),
})

const modelFromParts = (parts: ReadonlyArray<Response.StreamPartEncoded>) =>
  Model.make(
    'scripted',
    'engine-test',
    Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () => Effect.succeed([]),
        streamText: () => Stream.fromIterable(parts),
      }),
    ),
  )

const modelFromChunkedParts = (parts: ReadonlyArray<Response.StreamPartEncoded>) =>
  Model.make(
    'scripted',
    'engine-test-chunked',
    Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () => Effect.succeed([]),
        streamText: () => Stream.fromIterable(parts).pipe(Stream.rechunk(1_024)),
      }),
    ),
  )

const finalParts = (text: string): ReadonlyArray<Response.StreamPartEncoded> => [
  { type: 'text-start', id: 'answer' },
  { type: 'text-delta', id: 'answer', delta: text },
  { type: 'text-end', id: 'answer' },
  { type: 'finish', reason: 'stop', usage },
]

const deltaParts = (deltas: ReadonlyArray<string>): ReadonlyArray<Response.StreamPartEncoded> => [
  { type: 'text-start', id: 'answer' },
  ...deltas.map((delta): Response.StreamPartEncoded => ({
    type: 'text-delta',
    id: 'answer',
    delta,
  })),
  { type: 'text-end', id: 'answer' },
  { type: 'finish', reason: 'stop', usage },
]

const boundedResponseAgent = (
  policy: AgentPolicy = AgentPolicy.make({
    maxTurns: 2,
    maxToolCalls: 1,
    maxDuration: '30 seconds',
    toolConcurrency: 1,
  }),
) =>
  Agent.make('bounded-response', {
    input: Schema.String,
    output: Schema.String,
    instructions: 'Answer.',
    toolkit: Toolkit.empty,
    policy,
  })

const HostedSearch = Tool.providerDefined({
  id: 'test.web_search',
  customName: 'HostedSearch',
  providerName: 'web_search',
  parameters: Schema.Struct({ query: Schema.String }),
  success: Schema.Struct({ status: Schema.String }),
})(undefined)

const hostedTools = Toolkit.make(HostedSearch)

const hostedDefinition = Agent.make('hosted-tool', {
  input: Schema.Struct({ question: Schema.String }),
  output: Schema.Struct({ answer: Schema.String }),
  instructions: 'Search before answering.',
  toolkit: hostedTools,
  policy: AgentPolicy.make({
    maxTurns: 2,
    maxToolCalls: 1,
    maxDuration: '30 seconds',
    toolConcurrency: 1,
  }),
})

const failureFrom = <E>(exit: Exit.Exit<unknown, E>): E => {
  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isSuccess(exit)) {
    throw new Error('Expected the Effect to fail')
  }

  const failure = Cause.findErrorOption(exit.cause)

  if (Option.isNone(failure)) {
    throw new Error(`Expected a typed failure in the Cause: ${Cause.pretty(exit.cause)}`)
  }

  return failure.value
}

const testLayer = Layer.mergeAll(
  identifiers,
  ThreadHistory.layer,
  RunContextPreparationPassthrough,
)

const RefusalQuery = Tool.make('query_warehouse', {
  parameters: Schema.Struct({ sql: Schema.String }),
  success: Schema.Struct({ rows: Schema.Array(Schema.Int), truncated: Schema.Boolean }),
}).annotate(ToolExecutionClass, 'readonly')

const refusalSandbox = SandboxImplementation.make({
  isolation: 'unisolated',
  identity: 'scripted-refusal-executor',
})

const refusalMessage = (source: string): string =>
  `SyntaxError: Unexpected token (line 1, column 14)\n  ${source}\nExample: async () => ({ ok: true })`

const refusalScriptedModel = (script: ReadonlyArray<ReadonlyArray<Response.StreamPartEncoded>>) => {
  const requests: Array<Prompt.Prompt> = []

  const model = Model.make(
    'scripted',
    'refusal-engine-test',
    Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () => Effect.succeed([]),
        streamText: (request) => {
          requests.push(request.prompt)

          return Stream.fromIterable(script[Math.min(requests.length - 1, script.length - 1)] ?? [])
        },
      }),
    ),
  )

  return { model, requests }
}

const refusalToolResults = (prompt: Prompt.Prompt | undefined): ReadonlyArray<unknown> =>
  prompt === undefined
    ? []
    : prompt.content.flatMap((message) =>
      typeof message.content === 'string'
        ? []
        : message.content.flatMap((part) => part.type === 'tool-result' ? [part.result] : [])
    )

const refusalCodeMode = (executor: Layer.Layer<CodeExecutor>) => {
  const definition = CodeMode.make('run_program', {
    description: 'Run one JavaScript program that may call warehouse.query.',
    tools: { warehouse: { query: RefusalQuery } },
  })

  const agent = Agent.make('code-mode-refusal', {
    input: Schema.String,
    output: Schema.Struct({ answer: Schema.String }),
    instructions: 'Use the program Tool.',
    toolkit: Toolkit.make(definition.tool),
    policy: AgentPolicy.make({
      maxTurns: 6,
      maxToolCalls: 24,
      maxDuration: '30 seconds',
      toolConcurrency: 1,
    }),
  })

  const handlers = definition.handlers.pipe(
    Layer.provide(executor),
    Layer.provide(
      Toolkit.make(RefusalQuery).toLayer({
        query_warehouse: () => Effect.succeed({ rows: [], truncated: false }),
      }),
    ),
  )

  return { definition, agent, handlers }
}

const refusalParts = (
  id: string,
  name: string,
  code: string,
): ReadonlyArray<Response.StreamPartEncoded> => [
  { type: 'tool-call', id, name, params: { code }, providerExecuted: false },
  { type: 'finish', reason: 'tool-calls', usage },
]

const refusedExecutor = CodeExecutor.of({
  execute: (request) =>
    Effect.fail(
      CodeSourceError.make({
        implementation: refusalSandbox,
        reason: 'invalid',
        message: refusalMessage(request.source),
      }),
    ),
})

layer(testLayer)('RUN-001 Phase 1 AgentRuntime', (it) => {
  it.effect(
    'keeps completed Tool results when canonical span create, wrap, or close defects',
    () => {
      const reports: Array<Cause.Cause<unknown>> = []
      const createDefect = new Error('canonical-span-create-defect')
      const wrapDefect = new Error('canonical-span-wrap-defect')
      const wrapCloseDefect = new Error('canonical-span-wrap-close-defect')
      const closeDefect = new Error('canonical-span-close-defect')

      class CloseDefectSpan extends Tracer.NativeSpan {
        override end(): void {
          throw closeDefect
        }
      }

      const tracer = Tracer.make({
        span(options) {
          if (options.name === 'execute_tool create_safe') throw createDefect
          if (options.name === 'execute_tool wrap_safe') {
            const allocated = new Tracer.NativeSpan(options)

            return new Proxy(allocated, {
              get(target, property) {
                if (property === 'sampled') throw wrapDefect
                if (property === 'end') {
                  return (endTime: bigint, exit: Exit.Exit<unknown, unknown>): void => {
                    target.end(endTime, exit)
                    throw wrapCloseDefect
                  }
                }
                const value = Reflect.get(target, property, target)

                return typeof value === 'function' ? value.bind(target) : value
              },
            })
          }

          const span = options.name === 'execute_tool close_safe'
            ? new CloseDefectSpan(options)
            : new Tracer.NativeSpan(options)

          return span
        },
      })

      const reporter = ErrorReporter.make(({ cause }) => {
        reports.push(cause)
      })

      const CreateSafe = Tool.make('create_safe', {
        parameters: Schema.Struct({ value: Schema.String }),
        success: Schema.String,
      })

      const WrapSafe = Tool.make('wrap_safe', {
        parameters: Schema.Struct({ value: Schema.String }),
        success: Schema.String,
      })

      const CloseSafe = Tool.make('close_safe', {
        parameters: Schema.Struct({ value: Schema.String }),
        success: Schema.String,
      })

      const tools = Toolkit.make(CreateSafe, WrapSafe, CloseSafe)

      const model = Model.make(
        'scripted',
        'span-lifecycle-defects',
        Layer.effect(
          LanguageModel.LanguageModel,
          Effect.gen(function*() {
            const turn = yield* Ref.make(0)

            return yield* LanguageModel.make({
              generateText: () => Effect.succeed([]),
              streamText: () =>
                Stream.unwrap(
                  Ref.getAndUpdate(turn, (value) => value + 1).pipe(
                    Effect.map((value) =>
                      Stream.fromIterable<Response.StreamPartEncoded>(
                        value === 0
                          ? [
                            {
                              type: 'tool-call',
                              id: 'span-create-1',
                              name: 'create_safe',
                              params: { value: 'create' },
                              providerExecuted: false,
                            },
                            {
                              type: 'tool-call',
                              id: 'span-wrap-1',
                              name: 'wrap_safe',
                              params: { value: 'wrap' },
                              providerExecuted: false,
                            },
                            {
                              type: 'tool-call',
                              id: 'span-close-1',
                              name: 'close_safe',
                              params: { value: 'close' },
                              providerExecuted: false,
                            },
                            { type: 'finish', reason: 'tool-calls', usage },
                          ]
                          : finalParts('{"answer":"done"}'),
                      )
                    ),
                  ),
                ),
            })
          }),
        ),
      )

      const definition = Agent.make('span-lifecycle-defects', {
        input: Schema.Struct({ question: Schema.String }),
        output: Schema.Struct({ answer: Schema.String }),
        instructions: 'Call all three Tools, then answer.',
        toolkit: tools,
        policy: AgentPolicy.make({
          maxTurns: 2,
          maxToolCalls: 3,
          maxDuration: '30 seconds',
          toolConcurrency: 1,
        }),
      })

      let createAttempts = 0
      let wrapAttempts = 0
      let closeAttempts = 0

      return Effect.gen(function*() {
        const exit = yield* AgentRuntime.stream(Agent.withModel(definition, model), {
          question: 'exercise span lifecycle',
        }).pipe(
          Stream.runCollect,
          Effect.provide(
            tools.toLayer({
              create_safe: () =>
                Effect.sync(() => {
                  createAttempts += 1

                  return 'create-result'
                }),
              wrap_safe: () =>
                Effect.sync(() => {
                  wrapAttempts += 1

                  return 'wrap-result'
                }),
              close_safe: () =>
                Effect.sync(() => {
                  closeAttempts += 1

                  return 'close-result'
                }),
            }),
          ),
          Effect.exit,
        )

        if (Exit.isFailure(exit)) throw new Error('Span lifecycle telemetry changed Tool success')
        expect(createAttempts).toBe(1)
        expect(wrapAttempts).toBe(1)
        expect(closeAttempts).toBe(1)
        expect(exit.value.filter((event) => event._tag === 'ToolCallSucceeded')).toEqual([
          expect.objectContaining({
            toolCallId: 'span-create-1',
            toolName: 'create_safe',
            result: 'create-result',
          }),
          expect.objectContaining({
            toolCallId: 'span-wrap-1',
            toolName: 'wrap_safe',
            result: 'wrap-result',
          }),
          expect.objectContaining({
            toolCallId: 'span-close-1',
            toolName: 'close_safe',
            result: 'close-result',
          }),
        ])
        expect(exit.value.filter((event) => event._tag === 'RunCompleted')).toHaveLength(1)
        expect(
          reports.flatMap((cause) => cause.reasons.filter(Cause.isDieReason).map(({ defect }) => defect)),
        ).toEqual([createDefect, wrapDefect, wrapCloseDefect, closeDefect])
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.effect(Tracer.Tracer, Effect.succeed(tracer)),
            ErrorReporter.layer([reporter]),
          ),
        ),
      )
    },
  )

  it.effect('overrides apparent Tool success when the handler stream later fails', () => {
    const postTerminalSecret = 'post-terminal-handler-secret'

    const postTerminalFailure = AiError.make({
      module: 'Toolkit',
      method: 'lookup.handle',
      reason: AiError.UnknownError.make({ description: postTerminalSecret }),
    })

    const postTerminalInterruptor = 4242

    const Lookup = Tool.make('lookup', {
      parameters: Schema.Struct({ query: Schema.String }),
      success: Schema.String,
    })

    const tools = Toolkit.make(Lookup)

    const anomalousRuntime = Effect.map(
      tools,
      (native) =>
        ({
          tools: native.tools,
          handle: <Name extends keyof typeof tools.tools>(
            name: Name,
            parameters: Schema.Json,
            toolCallId?: string,
          ) =>
            native.handle(name, parameters, toolCallId).pipe(
              Effect.map((results) =>
                results.pipe(
                  // Defects and interruption have error channel `never`, so this adversarial
                  // composed Cause works for every generic Tool without widening HandlerError.
                  Stream.concat(
                    Stream.failCause(
                      Cause.combine(
                        Cause.die(postTerminalFailure),
                        Cause.interrupt(postTerminalInterruptor),
                      ),
                    ),
                  ),
                )
              ),
            ),
        }) satisfies Toolkit.WithHandler<typeof tools.tools>,
    )

    // Test-only Effect AI Toolkit seam: runtime execution consumes the Toolkit Effect and
    // `tools`; handler Layer construction stays on the native `tools` value below.
    const anomalousTools = Object.assign(anomalousRuntime, {
      '~effect/ai/Toolkit': '~effect/ai/Toolkit' as const,
      tools: tools.tools,
    }) as Toolkit.Toolkit<typeof tools.tools>

    const model = modelFromParts([
      {
        type: 'tool-call',
        id: 'post-terminal-1',
        name: 'lookup',
        params: { query: 'status' },
        providerExecuted: false,
      },
      { type: 'finish', reason: 'tool-calls', usage },
    ])

    const definition = Agent.make('post-terminal-tool-failure', {
      input: Schema.Struct({ question: Schema.String }),
      output: Schema.Struct({ answer: Schema.String }),
      instructions: 'Look up the status.',
      toolkit: anomalousTools,
      policy: AgentPolicy.make({
        maxTurns: 2,
        maxToolCalls: 1,
        maxDuration: '30 seconds',
        toolConcurrency: 1,
      }),
    })

    const finalized = Ref.makeUnsafe(0)

    const toolLayer = tools.toLayer({
      lookup: () =>
        Effect.succeed('apparently successful').pipe(
          Effect.ensuring(Ref.update(finalized, (count) => count + 1)),
        ),
    })

    return Effect.gen(function*() {
      const observed = yield* Ref.make<ReadonlyArray<RunEvent>>([])

      const exit = yield* AgentRuntime.stream(Agent.withModel(definition, model), {
        question: 'status',
      }).pipe(
        Stream.tap((event) => Ref.update(observed, (events) => [...events, event])),
        Stream.runDrain,
        Effect.provide(toolLayer),
        Effect.exit,
      )

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        throw new Error('Expected the post-terminal Tool failure to escape as a defect')
      }
      expect(
        exit.cause.reasons
          .filter(Cause.isDieReason)
          .map((reason) => reason.defect)
          .includes(postTerminalFailure),
      ).toBe(true)
      expect(Cause.interruptors(exit.cause).has(postTerminalInterruptor)).toBe(true)
      expect(exit.cause.reasons.filter(Cause.isFailReason)).toEqual([])
      expect(yield* Ref.get(finalized)).toBe(1)

      const terminalEvents = (yield* Ref.get(observed)).filter(
        (event) => event._tag === 'ToolCallSucceeded' || event._tag === 'ToolCallFailed',
      )

      expect(terminalEvents).toEqual([
        expect.objectContaining({
          _tag: 'ToolCallFailed',
          toolCallId: 'post-terminal-1',
          toolName: 'lookup',
          providerExecuted: false,
        }),
      ])
      expect(terminalEvents.some((event) => event._tag === 'ToolCallSucceeded')).toBe(false)
    })
  })
  it.effect('preflights the complete Tool batch before starting any handler', () =>
    Effect.gen(function*() {
      const starts = yield* Ref.make(0)
      const events = yield* Ref.make<ReadonlyArray<RunEvent>>([])

      const Lookup = Tool.make('lookup', {
        parameters: Schema.Struct({ value: Schema.Int }),
        success: Schema.String,
      })

      const tools = Toolkit.make(Lookup)

      const definition = Agent.make('batch-preflight', {
        input: Schema.Struct({ question: Schema.String }),
        output: Schema.Struct({ answer: Schema.String }),
        instructions: 'Run lookups.',
        toolkit: tools,
        policy: AgentPolicy.make({
          maxTurns: 2,
          maxToolCalls: 2,
          maxDuration: '30 seconds',
          toolConcurrency: 2,
        }),
      })

      const model = modelFromParts([
        {
          type: 'tool-call',
          id: 'lookup-valid',
          name: 'lookup',
          params: { value: 1 },
          providerExecuted: false,
        },
        {
          type: 'tool-call',
          id: 'lookup-invalid',
          name: 'lookup',
          params: { value: 'not-an-int' },
          providerExecuted: false,
        },
        { type: 'finish', reason: 'tool-calls', usage },
      ])

      const toolLayer = tools.toLayer({
        lookup: () => Ref.update(starts, (value) => value + 1).pipe(Effect.as('unexpected')),
      })

      const exit = yield* AgentRuntime.stream(Agent.withModel(definition, model), {
        question: 'lookup',
      }).pipe(
        Stream.tap((event) => Ref.update(events, (all) => [...all, event])),
        Stream.runDrain,
        Effect.provide(toolLayer),
        Effect.exit,
      )

      failureFrom(exit)
      const observed = yield* Ref.get(events)

      expect(yield* Ref.get(starts)).toBe(0)
      expect(observed.some((event) => event._tag === 'ToolCallStarted')).toBe(false)
      expect(observed.filter((event) => event._tag === 'RunFailed')).toHaveLength(1)
    }))

  it.effect('rejects duplicate provider terminals before appending any Tool success', () =>
    Effect.gen(function*() {
      const events = yield* Ref.make<ReadonlyArray<RunEvent>>([])

      const agent = Agent.withModel(
        hostedDefinition,
        modelFromParts([
          {
            type: 'tool-call',
            id: 'hosted-duplicate',
            name: 'HostedSearch',
            params: { query: 'duplicate' },
            providerExecuted: true,
          },
          {
            type: 'tool-result',
            id: 'hosted-duplicate',
            name: 'HostedSearch',
            result: { status: 'first' },
            isFailure: false,
            providerExecuted: true,
          },
          {
            type: 'tool-result',
            id: 'hosted-duplicate',
            name: 'HostedSearch',
            result: { status: 'second' },
            isFailure: false,
            providerExecuted: true,
          },
          { type: 'finish', reason: 'tool-calls', usage },
        ]),
      )

      const exit = yield* AgentRuntime.stream(agent, { question: 'duplicate' }).pipe(
        Stream.tap((event) => Ref.update(events, (all) => [...all, event])),
        Stream.runDrain,
        Effect.exit,
      )

      const failure = failureFrom(exit)
      const observed = yield* Ref.get(events)

      expect(failure).toBeInstanceOf(ModelProtocolError)
      expect(failure.message).toContain('more than one terminal result')
      expect(observed.filter((event) => event._tag === 'ToolCallSucceeded')).toHaveLength(0)
      expect(observed.filter((event) => event._tag === 'RunFailed')).toHaveLength(1)
    }))

  it.effect('refunds boundary refusals and stops after three consecutive ones', () =>
    Effect.gen(function*() {
      const { definition, agent, handlers } = refusalCodeMode(
        Layer.succeed(CodeExecutor, refusedExecutor),
      )
      const { model, requests } = refusalScriptedModel([
        refusalParts('code-1', definition.name, 'async () => {'),
        refusalParts('code-2', definition.name, 'async () => {'),
        refusalParts('code-3', definition.name, 'async () => {'),
        finalParts('{"answer":"never"}'),
      ])
      const budget = yield* makeUsageBudget(UsageBudgetLimits.make({ maxToolCalls: 1 }))

      const exit = yield* AgentRuntime.run(Agent.withModel(agent, model), 'go', {
        budget: toRunBudgetHook(budget),
      }).pipe(
        Effect.provide(handlers),
        Effect.exit,
      )

      const failure = failureFrom(exit)

      if (failure._tag !== 'CodeModeBoundaryRefusalLimitExceeded') {
        throw new Error(`Expected CodeModeBoundaryRefusalLimitExceeded, received ${failure._tag}`)
      }
      expect(failure.limit).toBe(3)
      expect(failure.refusals).toBe(3)
      expect(failure.message).toContain('Code Mode boundary refusal limit')
      expect(requests).toHaveLength(3)
      expect((yield* budget.snapshot).toolCalls).toBe(0)

      const firstRefusal = refusalToolResults(requests[1])

      expect(firstRefusal[0]).toMatchObject({
        _tag: 'CodeModeFailure',
        errorTag: 'CodeSourceError',
        boundaryRefusal: true,
      })
      expect(firstRefusal[0]).toMatchObject({
        message: expect.stringContaining('line 1, column 14'),
      })
    }))

  it.effect('keeps the consecutive refusal count across a resumed Attempt', () =>
    Effect.gen(function*() {
      const { definition, agent, handlers } = refusalCodeMode(
        Layer.succeed(CodeExecutor, refusedExecutor),
      )
      const { model, requests } = refusalScriptedModel([
        refusalParts('code-3', definition.name, 'async () => {'),
        finalParts('{"answer":"never"}'),
      ])

      const exit = yield* EngineRuntime.run(Agent.withModel(agent, model), 'go', {
        resumeUsage: {
          committedTurns: 2,
          toolCalls: 0,
          programmaticToolCalls: 0,
          consecutiveToolFailures: 0,
          finalizationUsed: false,
          consecutiveBoundaryRefusals: 2,
          modelCalls: 2,
          inputTokens: 0,
          outputTokens: 0,
          lastInputTokens: 0,
          lastOutputTokens: 0,
          costMicrousd: 0,
        },
      }).pipe(
        Effect.provide(handlers),
        Effect.exit,
      )

      const failure = failureFrom(exit)

      if (failure._tag !== 'CodeModeBoundaryRefusalLimitExceeded') {
        throw new Error(`Expected CodeModeBoundaryRefusalLimitExceeded, received ${failure._tag}`)
      }
      expect(failure.limit).toBe(3)
      expect(failure.refusals).toBe(3)
      expect(requests).toHaveLength(1)
    }))

  it.effect('runs a later valid program after one refusal without charging it', () =>
    Effect.gen(function*() {
      const { model, requests } = refusalScriptedModel([
        refusalParts('code-1', 'run_program', 'async () => {'),
        refusalParts('code-2', 'run_program', 'async () => ({ ok: true })'),
        finalParts('{"answer":"done"}'),
      ])
      const budget = yield* makeUsageBudget(UsageBudgetLimits.make({ maxToolCalls: 1 }))
      let attempts = 0

      const executor = CodeExecutor.of({
        execute: (request) =>
          Effect.suspend(() => {
            attempts += 1

            return attempts === 1
              ? Effect.fail(
                CodeSourceError.make({
                  implementation: refusalSandbox,
                  reason: 'invalid',
                  message: refusalMessage(request.source),
                }),
              )
              : Effect.succeed(
                CodeExecutionResult.make({
                  implementation: refusalSandbox,
                  value: { ok: true },
                  logs: [],
                  resourceUse: {
                    wallTime: Duration.millis(1),
                    hostCalls: 0,
                    logBytes: 0,
                    resultBytes: 11,
                  },
                }),
              )
          }),
      })
      const { agent, handlers } = refusalCodeMode(Layer.succeed(CodeExecutor, executor))

      const events = yield* AgentRuntime.stream(Agent.withModel(agent, model), 'go', {
        budget: toRunBudgetHook(budget),
      }).pipe(
        Stream.runCollect,
        Effect.provide(handlers),
      )

      expect(attempts).toBe(2)
      expect((yield* budget.snapshot).toolCalls).toBe(1)
      expect(Array.from(events).at(-1)).toMatchObject({ _tag: 'RunCompleted' })
      expect(refusalToolResults(requests[2])[1]).toMatchObject({ result: { ok: true } })
    }))

  it.effect('checks retained bytes before parts and reports turn context without content', () =>
    Effect.gen(function*() {
      const agent = boundedResponseAgent()
      const model = modelFromParts(deltaParts(['SECRET']))
      const exit = yield* AgentRuntime.run(Agent.withModel(agent, model), 'go', {
        bufferLimits: { maxModelResponseParts: 1, maxModelResponseBytes: 200 },
      }).pipe(Effect.exit)
      const failure = failureFrom(exit)

      expect(failure).toBeInstanceOf(ModelProtocolError)
      expect(failure.message).toContain('retained-byte response bound')
      expect(failure.message).not.toContain('part response bound')
      expect(failure.message).toContain('during a turn')
      expect(failure.message).toContain('1 parts and 122 retained bytes')
      expect(failure.message).toContain('limits: 1 parts, 200 bytes')
      expect(failure.message).not.toContain('SECRET')
    }))

  it.effect('reports the part bound with counts, bytes, limits and turn context', () =>
    Effect.gen(function*() {
      const agent = boundedResponseAgent()
      const model = modelFromParts(deltaParts(['SECRET', 'SECRET', 'SECRET']))
      const exit = yield* AgentRuntime.run(Agent.withModel(agent, model), 'go', {
        bufferLimits: { maxModelResponseParts: 3, maxModelResponseBytes: 10_000 },
      }).pipe(Effect.exit)
      const failure = failureFrom(exit)

      expect(failure).toBeInstanceOf(ModelProtocolError)
      expect(failure.message).toContain('part response bound')
      expect(failure.message).not.toContain('retained-byte response bound')
      expect(failure.message).toContain('during a turn')
      expect(failure.message).toContain('3 parts and 408 retained bytes')
      expect(failure.message).toContain('limits: 3 parts, 10000 bytes')
      expect(failure.message).not.toContain('SECRET')
    }))

  it.effect('reports overflow-retry context when a retried model call exceeds a bound', () =>
    Effect.gen(function*() {
      const model = Model.make(
        'scripted',
        'overflow-retry-bound',
        Layer.effect(
          LanguageModel.LanguageModel,
          Effect.gen(function*() {
            const calls = yield* Ref.make(0)

            return yield* LanguageModel.make({
              generateText: () => Effect.succeed([]),
              streamText: () =>
                Stream.unwrap(
                  Ref.getAndUpdate(calls, (count) => count + 1).pipe(
                    Effect.map((count) =>
                      count === 0
                        ? Stream.fail(
                          AiError.AiError.make({
                            module: 'test',
                            method: 'streamText',
                            reason: AiError.UnknownError.make({ description: 'context_length_exceeded' }),
                          }),
                        )
                        : Stream.fromIterable(deltaParts(['SECRET']))
                    ),
                  ),
                ),
            })
          }),
        ),
      )
      const agent = boundedResponseAgent(
        AgentPolicy.make({
          maxTurns: 2,
          maxToolCalls: 1,
          maxDuration: '30 seconds',
          toolConcurrency: 1,
          contextTokenLimit: 100_000,
          compaction: CompactionPolicy.make({ keepRecentTokens: 300, mode: 'summarize' }),
        }),
      )
      const exit = yield* AgentRuntime.run(Agent.withModel(agent, model), 'go', {
        bufferLimits: { maxModelResponseBytes: 200 },
      }).pipe(
        Effect.provide(ContextCompactor.layerRollover),
        Effect.exit,
      )
      const failure = failureFrom(exit)

      expect(failure).toBeInstanceOf(ModelProtocolError)
      expect(failure.message).toContain('retained-byte response bound')
      expect(failure.message).toContain('during an overflow retry')
      expect(failure.message).toContain('1 parts and 122 retained bytes')
      expect(failure.message).toContain('limits: 131072 parts, 200 bytes')
      expect(failure.message).not.toContain('SECRET')
    }))

  it.effect('keeps headless runs free of the observed-run event cap', () =>
    Effect.gen(function*() {
      const agent = boundedResponseAgent()
      const model = modelFromParts(deltaParts(['"done"']))
      const headless = yield* AgentRuntime.run(Agent.withModel(agent, model), 'go', {
        bufferLimits: { maxRunEvents: 2 },
      })

      expect(headless.output).toBe('done')

      const observedExit = yield* AgentRuntime.stream(Agent.withModel(agent, model), 'go', {
        bufferLimits: { maxRunEvents: 2 },
      }).pipe(Stream.runDrain, Effect.exit)
      const failure = failureFrom(observedExit)

      expect(failure).toBeInstanceOf(ModelProtocolError)
      expect(failure.message).toContain('2-event buffer limit')
    }))

  it.effect('completes 65536 one-token deltas in an ordinary Turn', () =>
    Effect.gen(function*() {
      const agent = boundedResponseAgent()
      const model = modelFromChunkedParts(
        deltaParts(['"', ...Array.from({ length: 65_534 }, () => 'a'), '"']),
      )
      const result = yield* AgentRuntime.run(Agent.withModel(agent, model), 'go')

      expect(result.output).toBe('a'.repeat(65_534))
    }), 30_000)

  it.effect('completes 65536 one-token deltas in an observed Run', () =>
    Effect.gen(function*() {
      const agent = boundedResponseAgent()
      const model = modelFromChunkedParts(
        deltaParts(['"', ...Array.from({ length: 65_534 }, () => 'a'), '"']),
      )
      let events = 0

      yield* AgentRuntime.stream(Agent.withModel(agent, model), 'go').pipe(
        Stream.runForEach(() => Effect.sync(() => void (events += 1))),
      )

      expect(events).toBe(65_541)
    }), 30_000)

  it.effect('ends a stream of empty deltas at the retained-byte bound', () =>
    Effect.gen(function*() {
      const agent = boundedResponseAgent()
      const model = modelFromChunkedParts(deltaParts(Array.from({ length: 131_072 }, () => '')))
      const exit = yield* AgentRuntime.run(Agent.withModel(agent, model), 'go').pipe(Effect.exit)
      const failure = failureFrom(exit)

      expect(failure).toBeInstanceOf(ModelProtocolError)
      expect(failure.message).toContain('retained-byte response bound')
      expect(failure.message).toContain('during a turn')
      expect(failure.message).toContain('122461 parts and 16777142 retained bytes')
      expect(failure.message).toContain('limits: 131072 parts, 16777216 bytes')
    }), 30_000)

  it.effect(
    'keeps the part ceiling at 131072 for cheaper parts and clamps caller raises',
    () =>
      Effect.gen(function*() {
        const agent = boundedResponseAgent()
        const parts: Array<Response.StreamPartEncoded> = []

        for (let index = 0; index < 65_536; index += 1) {
          const id = index.toString(16).padStart(4, '0')
          parts.push({ type: 'text-start', id }, { type: 'text-end', id })
        }
        parts.push({ type: 'text-start', id: 'overflow' })
        parts.push({ type: 'text-end', id: 'overflow' })
        parts.push({ type: 'finish', reason: 'stop', usage })

        const model = modelFromChunkedParts(parts)
        const exit = yield* AgentRuntime.run(Agent.withModel(agent, model), 'go', {
          bufferLimits: { maxModelResponseParts: 999_999, maxModelResponseBytes: 999_999_999 },
        }).pipe(Effect.exit)
        const failure = failureFrom(exit)

        expect(failure).toBeInstanceOf(ModelProtocolError)
        expect(failure.message).toContain('part response bound')
        expect(failure.message).toContain('during a turn')
        expect(failure.message).toContain('131072 parts and 15597568 retained bytes')
        expect(failure.message).toContain('limits: 131072 parts, 16777216 bytes')
      }),
    30_000,
  )
})

it.effect('Should write generic usage and cache-token attributes on the model span', () => {
  const spans: Array<Tracer.NativeSpan> = []
  const parts: ReadonlyArray<Response.StreamPartEncoded> = [
    { type: 'text-start', id: 'answer' },
    { type: 'text-delta', id: 'answer', delta: '"done"' },
    { type: 'text-end', id: 'answer' },
    {
      type: 'finish',
      reason: 'stop',
      usage: {
        inputTokens: { total: 10, cacheRead: 4, cacheWrite: 2 },
        outputTokens: { total: 3 },
      },
    },
  ]
  const model = Model.make(
    'scripted',
    'model-telemetry',
    Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () => Effect.succeed([]),
        streamText: () => Stream.fromIterable(parts),
      }),
    ),
  )
  const agent = Agent.withModel(
    Agent.make('model-telemetry', {
      input: Schema.String,
      output: Schema.String,
      instructions: 'Answer the question.',
      toolkit: Toolkit.empty,
    }),
    model,
  )

  return Effect.gen(function*() {
    yield* AgentRuntime.run(agent, 'go')

    const chat = spans.find((span) => span.name === 'LanguageModel.streamText')

    if (chat === undefined) throw new Error('Expected a model span')

    expect(chat.attributes.get('gen_ai.usage.input_tokens')).toBe(10)
    expect(chat.attributes.get('gen_ai.usage.output_tokens')).toBe(3)
    expect(chat.attributes.get('gen_ai.usage.cache_read_input_tokens')).toBe(4)
    expect(chat.attributes.get('gen_ai.usage.cache_write_input_tokens')).toBe(2)
  }).pipe(
    Effect.provide(testLayer),
    Effect.provideService(
      Tracer.Tracer,
      Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options)

          spans.push(span)

          return span
        },
      }),
    ),
  )
})

it.effect('Should accept provider usage whose reasoning exceeds the completion total', () => {
  const model = modelFromParts([
    { type: 'text-start', id: 'answer' },
    { type: 'text-delta', id: 'answer', delta: '"done"' },
    { type: 'text-end', id: 'answer' },
    {
      type: 'finish',
      reason: 'stop',
      usage: {
        inputTokens: { total: 10, cacheRead: 4, cacheWrite: 2 },
        outputTokens: { total: 3, reasoning: 5, text: -2 },
      },
    },
  ])
  const agent = Agent.withModel(
    Agent.make('model-usage-totals', {
      input: Schema.String,
      output: Schema.String,
      instructions: 'Answer the question.',
      toolkit: Toolkit.empty,
    }),
    model,
  )

  return Effect.gen(function*() {
    const result = yield* AgentRuntime.run(agent, 'go')

    expect({ turns: result.turns, usage: result.usage }).toMatchObject({
      turns: 1,
      usage: { inputTokens: 10, outputTokens: 3 },
    })
  }).pipe(Effect.provide(testLayer))
})

it.effect('Should reject a negative provider usage remainder that has no over-total component', () => {
  const model = modelFromParts([
    { type: 'text-start', id: 'answer' },
    { type: 'text-delta', id: 'answer', delta: '"done"' },
    { type: 'text-end', id: 'answer' },
    {
      type: 'finish',
      reason: 'stop',
      usage: {
        inputTokens: { total: 10, cacheRead: 4, cacheWrite: 2 },
        outputTokens: { total: 10, reasoning: 2, text: -5 },
      },
    },
  ])
  const agent = Agent.withModel(
    Agent.make('model-usage-negative-remainder', {
      input: Schema.String,
      output: Schema.String,
      instructions: 'Answer the question.',
      toolkit: Toolkit.empty,
    }),
    model,
  )

  return Effect.gen(function*() {
    const exit = yield* AgentRuntime.run(agent, 'go').pipe(Effect.exit)
    const failure = failureFrom(exit)

    expect(failure).toBeInstanceOf(ModelProtocolError)
    expect(failure.message).toContain('non-negative safe integers')
  }).pipe(Effect.provide(testLayer))
})

const decodeLogged = <A, I>(schema: Schema.Codec<A, I>, input: I): A =>
  Option.getOrThrow(Schema.decodeOption(schema)(input))

const LOG_THREAD_ID = decodeLogged(ThreadId, 'thread-settlement-log')
const LOG_RUN_ID = decodeLogged(RunId, 'run-settlement-log')
const LOG_SUBMISSION_ID = decodeLogged(SubmissionId, 'submission-settlement-log')
const LOG_SETTLEMENT_ID = decodeLogged(SettlementId, 'settlement-settlement-log')
const LOG_RECEIPT_ID = decodeLogged(ReceiptId, 'receipt-settlement-log')
const LOG_DEPLOYMENT_ID = decodeLogged(DeploymentId, 'deployment-settlement-log')
const LOG_CREATED_AT = DateTime.makeUnsafe(1_000)

const logResultField = (result: Schema.Json | undefined) => result === undefined ? {} : { result }

const logHostStopField = (hostStop: Schema.Json | undefined) => hostStop === undefined ? {} : { hostStop }

const logSettlement = (
  outcome: 'completed' | 'failed' | 'aborted' | 'stopped',
  options: { readonly result?: Schema.Json; readonly hostStop?: Schema.Json; readonly hostFailure?: Schema.Json } = {},
): SubmissionSettledRecord =>
  Option.getOrThrow(
    Schema.decodeOption(SubmissionSettledRecord)(
      SubmissionSettled.make({
        submissionId: LOG_SUBMISSION_ID,
        settlementId: LOG_SETTLEMENT_ID,
        receiptId: LOG_RECEIPT_ID,
        outcome,
        runId: LOG_RUN_ID,
        ...logResultField(options.result),
        ...logHostStopField(options.hostStop),
        ...(options.hostFailure === undefined ? {} : { hostFailure: options.hostFailure }),
      }),
    ),
  )

const logRecord = (payload: SubmissionSettledRecord): RecordEnvelope =>
  RecordEnvelope.make({
    recordId: decodeLogged(RecordId, 'record-settlement-log'),
    family: 'thread',
    schemaVersion: 1,
    createdAt: LOG_CREATED_AT,
    deploymentId: LOG_DEPLOYMENT_ID,
    payload,
  })

const logBatchId = decodeLogged(BatchId, 'batch-settlement-log')
const logProducerId = decodeLogged(ProducerId, 'producer-settlement-log')
const logTail = decodeLogged(CanonicalSequence, 0)

const logPublication = (record: RecordEnvelope): SettlementPublication =>
  SettlementPublication.make({
    submissionId: LOG_SUBMISSION_ID,
    authority: { _tag: 'Owned' },
    append: AppendRequest.make({
      threadId: LOG_THREAD_ID,
      expectedTailSequence: logTail,
      batch: CommitBatch.make({ batchId: logBatchId, producerId: logProducerId, records: [record] }),
    }),
  })

const logResult = (record: RecordEnvelope, replayed: boolean): SettlementPublicationResult =>
  SettlementPublicationResult.make({
    record,
    tailSequence: decodeLogged(CanonicalSequence, 1),
    replayed,
  })

const logUnused = () => Effect.die(new Error('The settlement log test must not reach this adapter operation'))
const logUnusedStream = () => Stream.fromEffect(logUnused())

const logClaim = Claim.make({
  submissionId: LOG_SUBMISSION_ID,
  attemptId: decodeLogged(AttemptId, 'attempt-settlement-log'),
  inputPayload: {},
})

const logGeneration = {
  claim: logClaim,
  identity: {},
  checkActive: Effect.void,
  release: Effect.void,
  use: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
}

const logLedger = SubmissionLedger.of({
  capabilities: logUnused(),
  admit: logUnused,
  markReady: logUnused,
  lookup: logUnused,
  resolveAdmission: logUnused,
  selectHead: () => Effect.succeedSome(logClaim),
  markInputApplied: logUnused,
  finalizeSettlement: logUnused,
  requestAbort: logUnused,
  readAbortIntent: logUnused,
  claimJoining: logUnused,
  markJoined: logUnused,
  revertJoining: logUnused,
  suspend: logUnused,
  recordApprovalDecision: logUnused,
  markUnknown: logUnused,
  recordUnknownResolution: logUnused,
  recordChildSettled: logUnused,
  reserveChildBudget: logUnused,
  attachChildToReservation: logUnused,
  beginChildBudgetRelease: logUnused,
  releaseChildBudget: logUnused,
  scanNonterminal: logUnusedStream(),
  loadRecoverySnapshot: logUnused,
})

const logStore = ThreadStore.of({
  materialize: () => Effect.void,
  append: logUnused,
  readExecution: logUnused,
  read: logUnusedStream,
  readPrompt: logUnusedStream,
  observe: logUnusedStream,
  export: logUnused,
  inspectTail: () => Effect.succeed(ThreadTail.make({ threadId: LOG_THREAD_ID, tailSequence: logTail })),
  readIdentity: logUnused,
})

const logOwner = StorageOwner.of({
  identity: {},
  withMutation: (effect) => effect,
  withProgress: (_, effect) => effect,
  isClosed: () => false,
  hasOwner: () => false,
  closeSubmission: () => undefined,
  acquire: () => Effect.succeedSome(logGeneration),
})

const logRunStorageLayer = (publisher: SettlementPublisher['Service']) =>
  Layer.effect(RunStorage, makeRunStorage).pipe(
    Layer.provide(Layer.succeed(SettlementPublisher, publisher)),
    Layer.provide(Layer.succeed(SubmissionLedger, logLedger)),
    Layer.provide(Layer.succeed(ThreadStore, logStore)),
    Layer.provide(Layer.succeed(StorageOwner, logOwner)),
  )

const captureSettlementLogs = () => {
  const entries: Array<{ readonly message: unknown; readonly annotations: Readonly<Record<string, unknown>> }> = []
  const logger = Logger.map(Logger.formatStructured, (entry) => {
    entries.push({ message: entry.message, annotations: entry.annotations })
  })
  return { entries, layer: Logger.layer([logger]) }
}

it.effect('Should log one settlement line with the active trace id when the publication replays', () => {
  const captured = captureSettlementLogs()
  const spans: Array<Tracer.NativeSpan> = []

  return Effect.gen(function*() {
    const record = logRecord(
      logSettlement('failed', {
        result: { errorTag: 'AiError', message: 'The model call failed.', retryable: true },
      }),
    )
    const replayed = yield* Ref.make(false)
    const publisher = SettlementPublisher.of({
      publish: () =>
        Ref.getAndSet(replayed, true).pipe(
          Effect.map((alreadyPublished) => logResult(record, alreadyPublished)),
        ),
    })

    yield* Effect.gen(function*() {
      const storage = yield* RunStorage
      yield* Effect.withSpan('settle')(storage.publishSettlement(logPublication(record)))
      yield* Effect.withSpan('settle')(storage.publishSettlement(logPublication(record)))
    }).pipe(Effect.provide(logRunStorageLayer(publisher)))

    const settleSpan = spans.find((span) => span.name === 'settle')
    if (settleSpan === undefined) throw new Error('Expected a settle span')

    expect(captured.entries).toHaveLength(1)
    expect(captured.entries[0]).toEqual({
      message: 'agent run settled',
      annotations: {
        'effect_agent.settlement.outcome': 'failed',
        'effect_agent.settlement.code': 'AiError',
        'effect_agent.settlement.message': 'The model call failed.',
        'effect_agent.settlement.run_id': LOG_RUN_ID,
        'effect_agent.settlement.thread_id': LOG_THREAD_ID,
        'effect_agent.settlement.trace_id': settleSpan.traceId,
      },
    })
  }).pipe(
    Effect.provide(captured.layer),
    Effect.provideService(
      Tracer.Tracer,
      Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        },
      }),
    ),
  )
})

it.effect('Should log the stop code and message of a stopped settlement', () => {
  const captured = captureSettlementLogs()
  return Effect.gen(function*() {
    const record = logRecord(
      logSettlement('stopped', {
        hostStop: { code: 'ToolStepStalled', message: 'The tool step stopped responding.' },
      }),
    )
    const publisher = SettlementPublisher.of({
      publish: () => Effect.succeed(logResult(record, false)),
    })

    yield* Effect.gen(function*() {
      const storage = yield* RunStorage
      yield* storage.publishSettlement(logPublication(record))
    }).pipe(Effect.provide(logRunStorageLayer(publisher)))

    expect(captured.entries).toHaveLength(1)
    expect(captured.entries[0]).toMatchObject({
      message: 'agent run settled',
      annotations: {
        'effect_agent.settlement.outcome': 'stopped',
        'effect_agent.settlement.code': 'ToolStepStalled',
        'effect_agent.settlement.message': 'The tool step stopped responding.',
        'effect_agent.settlement.run_id': LOG_RUN_ID,
        'effect_agent.settlement.thread_id': LOG_THREAD_ID,
      },
    })
  }).pipe(Effect.provide(captured.layer))
})

it.effect('Should log the host cause of a failed settlement instead of the generic stop tag', () => {
  const captured = captureSettlementLogs()
  return Effect.gen(function*() {
    const record = logRecord(
      logSettlement('failed', {
        result: { errorTag: 'AgentRunStopped', message: 'the run stopped: ToolStepStalled', retryable: false },
        hostFailure: { _tag: 'ToolStepStalled' },
      }),
    )
    const publisher = SettlementPublisher.of({
      publish: () => Effect.succeed(logResult(record, false)),
    })

    yield* Effect.gen(function*() {
      const storage = yield* RunStorage
      yield* storage.publishSettlement(logPublication(record))
    }).pipe(Effect.provide(logRunStorageLayer(publisher)))

    expect(captured.entries).toHaveLength(1)
    expect(captured.entries[0]).toMatchObject({
      message: 'agent run settled',
      annotations: {
        'effect_agent.settlement.outcome': 'failed',
        'effect_agent.settlement.code': 'ToolStepStalled',
        'effect_agent.settlement.message': 'the run stopped: ToolStepStalled',
      },
    })
  }).pipe(Effect.provide(captured.layer))
})

it.effect('Should keep the stop diagnostic when the host failure names no cause', () => {
  const captured = captureSettlementLogs()
  return Effect.gen(function*() {
    const record = logRecord(
      logSettlement('failed', {
        result: { errorTag: 'AgentRunStopped', message: 'the run stopped', retryable: false },
        hostFailure: { message: 'a detail with no code' },
      }),
    )
    const publisher = SettlementPublisher.of({
      publish: () => Effect.succeed(logResult(record, false)),
    })

    yield* Effect.gen(function*() {
      const storage = yield* RunStorage
      yield* storage.publishSettlement(logPublication(record))
    }).pipe(Effect.provide(logRunStorageLayer(publisher)))

    expect(captured.entries[0]).toMatchObject({
      annotations: {
        'effect_agent.settlement.code': 'AgentRunStopped',
        'effect_agent.settlement.message': 'the run stopped',
      },
    })
  }).pipe(Effect.provide(captured.layer))
})

it.effect('Should log a settlement committed through the claimed session', () => {
  const captured = captureSettlementLogs()
  return Effect.gen(function*() {
    const record = logRecord(logSettlement('completed'))
    const publisher = SettlementPublisher.of({
      publish: () => Effect.succeed(logResult(record, false)),
    })

    yield* Effect.gen(function*() {
      const storage = yield* RunStorage
      const claimed = yield* storage.claim(ClaimRequest.make({ threadId: LOG_THREAD_ID }))
      if (Option.isNone(claimed)) throw new Error('Expected a claimed session')
      yield* claimed.value.publishSettlement(
        CanonicalBatch.make({
          batchId: logBatchId,
          producerId: logProducerId,
          records: [record],
        }),
      )
    }).pipe(Effect.provide(logRunStorageLayer(publisher)))

    expect(captured.entries).toHaveLength(1)
    expect(captured.entries[0]).toMatchObject({
      message: 'agent run settled',
      annotations: {
        'effect_agent.settlement.outcome': 'completed',
        'effect_agent.settlement.thread_id': LOG_THREAD_ID,
      },
    })
  }).pipe(Effect.provide(captured.layer))
})

it.effect('Should take retryability from each provider reason', () =>
  Effect.sync(() => {
    const provider = (reason: AiError.AiErrorReason) => AiError.make({ module: 'test', method: 'streamText', reason })

    expect([
      retryableOf(provider(AiError.RateLimitError.make({}))),
      retryableOf(provider(AiError.QuotaExhaustedError.make({}))),
      retryableOf(provider(AiError.AuthenticationError.make({ kind: 'InvalidKey' }))),
      retryableOf(provider(AiError.ContentPolicyError.make({ description: 'blocked' }))),
      retryableOf(new Error('plain')),
    ]).toEqual([true, false, false, false, false])
  }))
