import { expect, it, layer } from '@effect/vitest'
import * as Agent from '@systemfsoftware/agent/agent'
import { ModelProtocolError } from '@systemfsoftware/agent/agent-error'
import { AgentPolicy } from '@systemfsoftware/agent/agent-policy'
import * as AgentRuntime from '@systemfsoftware/agent/agent-runtime'
import { makeUsageBudget, UsageBudgetLimits } from '@systemfsoftware/agent/budget'
import { CodeExecutionResult, CodeExecutor, CodeSourceError } from '@systemfsoftware/agent/code-executor'
import * as CodeMode from '@systemfsoftware/agent/code-mode'
import { ToolExecutionClass } from '@systemfsoftware/agent/durable-step'
import { IdGenerator } from '@systemfsoftware/agent/id-generator'
import { RunId, ThreadId, TurnId } from '@systemfsoftware/agent/identifiers'
import { type RunEvent } from '@systemfsoftware/agent/run-event'
import { toRunBudgetHook } from '@systemfsoftware/agent/run-hooks'
import { SandboxImplementation } from '@systemfsoftware/agent/sandbox'
import * as AiError from 'effect/ai/AiError'
import * as LanguageModel from 'effect/ai/LanguageModel'
import * as Model from 'effect/ai/Model'
import type * as Prompt from 'effect/ai/Prompt'
import type * as Response from 'effect/ai/Response'
import * as Tool from 'effect/ai/Tool'
import * as Toolkit from 'effect/ai/Toolkit'
import * as Cause from 'effect/Cause'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as ErrorReporter from 'effect/ErrorReporter'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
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

const finalParts = (text: string): ReadonlyArray<Response.StreamPartEncoded> => [
  { type: 'text-start', id: 'answer' },
  { type: 'text-delta', id: 'answer', delta: text },
  { type: 'text-end', id: 'answer' },
  { type: 'finish', reason: 'stop', usage },
]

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

  expect(Option.isSome(failure)).toBe(true)
  if (Option.isNone(failure)) {
    throw new Error('Expected a typed failure in the Cause')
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
