import { expect, it } from '@effect/vitest'
import {
  CodeExecutionHost,
  codeExecutionHost,
  CodeExecutionResult,
  CodeExecutor,
  codeExecutor,
  type CodeHostCallResult,
} from '@systemfsoftware/agent/code-executor'
import * as CodeMode from '@systemfsoftware/agent/code-mode'
import { ToolExecutionClass } from '@systemfsoftware/agent/durable-step'
import { SandboxImplementation } from '@systemfsoftware/agent/sandbox'
import {
  type ProgrammaticCallOutcome,
  type ProgrammaticToolInput,
  ToolBroker,
  ToolBrokerConfigurationError,
  type ToolBrokerService,
  ToolBrokerUnavailableError,
} from '@systemfsoftware/agent/tool-broker'
import { CurrentToolCatalog } from '@systemfsoftware/agent/tool-exposure'
import * as Tool from 'effect/ai/Tool'
import * as Toolkit from 'effect/ai/Toolkit'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Ref from 'effect/Ref'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'

const Query = Tool.make('query_warehouse', {
  description: 'Run one read-only SQL query',
  parameters: Schema.Struct({ sql: Schema.String }),
  success: Schema.Struct({ rows: Schema.Array(Schema.Int), truncated: Schema.Boolean }),
}).annotate(ToolExecutionClass, 'readonly')

const Unannotated = Tool.make('unannotated', {
  parameters: Schema.Struct({ key: Schema.String }),
  success: Schema.String,
})

// ---------------------------------------------------------------------------
// Handler behavior through a full Run with a scripted CodeExecutor: the fake
// executor performs canned host calls so the capability's routing, envelope,
// and egress policy are observable without a real JavaScript engine.
// ---------------------------------------------------------------------------

const scriptedExecutorImplementation = SandboxImplementation.make({
  isolation: 'unisolated',
  identity: 'scripted-executor',
})

const invokingBroker = Effect.fnUntraced(function*<
  Tools extends Record<string, Tool.Any>,
>(withHandler: Toolkit.WithHandler<Tools>) {
  const handlers = yield* Effect.context<Tool.HandlerServices<Tools[keyof Tools]>>()

  const handle = Effect.fnUntraced(function*(input: ProgrammaticToolInput) {
    const parameters = Schema.decodeUnknownOption(Schema.Json)(input.encodedArguments)

    if (Option.isNone(parameters)) {
      return {
        _tag: 'ProgrammaticCallError' as const,
        index: undefined,
        errorTag: 'InvalidProgrammaticArguments',
        message: 'The programmatic call arguments are not JSON',
      } satisfies ProgrammaticCallOutcome
    }

    for (const name in withHandler.tools) {
      if (name !== input.toolName) continue

      const stream = yield* withHandler.handle(name, parameters.value, 'inner-call')
      const results = yield* Stream.runCollect(stream)
      const result = results[0]

      if (result === undefined) {
        return {
          _tag: 'ProgrammaticCallError' as const,
          index: undefined,
          errorTag: 'EmptyToolResult',
          message: 'The selected tool returned no result',
        } satisfies ProgrammaticCallOutcome
      }

      return {
        _tag: 'ProgrammaticCallSuccess' as const,
        index: 0,
        encodedResult: result.encodedResult,
      } satisfies ProgrammaticCallOutcome
    }

    return {
      _tag: 'ProgrammaticCallError' as const,
      index: undefined,
      errorTag: 'UnknownProgrammaticTool',
      message: `Tool ${input.toolName} is not in the pass toolkit`,
    } satisfies ProgrammaticCallOutcome
  })

  return {
    snapshot: Effect.succeed([]),
    invoke: (input: ProgrammaticToolInput) =>
      handle(input).pipe(
        Effect.orDie,
        Effect.updateContext((current: Context.Context<never>) => Context.merge(current, handlers)),
      ),
  }
})

const invokingBrokerService: ToolBrokerService = {
  outerCall: Effect.die('this program is not recorded'),
  openPass: invokingBroker,
}

class ProgramValue extends Context.Service<ProgramValue, string>()('code-mode-test/ProgramValue') {}

class CapturedValue extends Context.Service<CapturedValue, string>()('code-mode-test/CapturedValue') {}

const ReadProgramValue = Tool.make('read_program_value', {
  description: 'Read the value supplied to this program',
  parameters: Schema.Struct({}),
  success: Schema.String,
}).addDependency(ProgramValue).annotate(ToolExecutionClass, 'readonly')

const ReadCapturedValue = Tool.make('read_captured_value', {
  description: 'Read the service captured when handlers were built',
  parameters: Schema.Struct({}),
  success: Schema.String,
}).addDependency(CapturedValue).annotate(ToolExecutionClass, 'readonly')

const hostCallValue = (result: CodeHostCallResult): Schema.Json =>
  Match.value(result).pipe(
    Match.tag('CodeHostCallSuccess', ({ value }) => value),
    Match.tag('CodeHostCallFailure', () => null),
    Match.exhaustive,
  )

const scriptedResult = (value: Schema.Json): CodeExecutionResult =>
  CodeExecutionResult.make({
    implementation: scriptedExecutorImplementation,
    value,
    logs: [],
    resourceUse: {
      wallTime: Duration.millis(1),
      hostCalls: 1,
      logBytes: 0,
      resultBytes: 0,
    },
  })

const invokeDefinition = Effect.fnUntraced(function*<
  Name extends string,
  Namespaces extends CodeMode.CodeModeNamespaces,
  RedactionRequirements,
  Runtime,
  ProgramServices,
>(
  definition: CodeMode.CodeModeDefinition<Name, Namespaces, RedactionRequirements, Runtime, ProgramServices>,
) {
  const toolkit = yield* Toolkit.make(definition.tool)
  const stream = yield* toolkit.handle(definition.name, { code: 'async () => null' })

  return yield* Stream.runCollect(stream)
})

it.effect('filters executor inventory and guessed calls using the live invocation catalogue', () =>
  Effect.gen(function*() {
    const Hidden = Tool.make('hidden_records', {
      parameters: Schema.Struct({ sql: Schema.String }),
      success: Schema.String,
    }).annotate(ToolExecutionClass, 'readonly')

    const definition = CodeMode.make('run_javascript', {
      description: 'Run a program',
      includeDeclarations: false,
      tools: { warehouse: { query: Query, hidden: Hidden }, secrets: { read: Hidden } },
    })

    const brokerCalls = yield* Ref.make(0)

    const executor = CodeExecutor.of({
      execute: Effect.fnUntraced(function*(request) {
        const host = yield* CodeExecutionHost

        const hidden = yield* host.call({
          namespace: 'warehouse',
          method: 'hidden',
          argument: { sql: 'select' },
        })

        return CodeExecutionResult.make({
          implementation: scriptedExecutorImplementation,
          value: {
            namespaces: request.namespaces.map((namespace) => ({
              name: namespace.name,
              methods: namespace.methods,
            })),
            hidden,
          },
          logs: [],
          resourceUse: {
            wallTime: Duration.millis(1),
            hostCalls: 1,
            logBytes: 0,
            resultBytes: 0,
          },
        })
      }),
    })

    const entries = [
      {
        kind: 'code-mode' as const,
        nativeToolName: 'run_javascript',
        namespace: 'warehouse',
        method: 'query',
        tool: Query,
      },
      {
        kind: 'code-mode' as const,
        nativeToolName: 'run_javascript',
        namespace: 'warehouse',
        method: 'hidden',
        tool: Hidden,
      },
      {
        kind: 'code-mode' as const,
        nativeToolName: 'run_javascript',
        namespace: 'secrets',
        method: 'read',
        tool: Hidden,
      },
    ]

    const captured = yield* Layer.build(
      definition.handlers.pipe(
        Layer.provide(Layer.succeed(CodeExecutor, executor)),
        Layer.provide(
          Toolkit.make(Query, Hidden).toLayer({
            query_warehouse: () => Effect.succeed({ rows: [], truncated: false }),
            hidden_records: () => Effect.succeed('hidden'),
          }),
        ),
      ),
    ).pipe(Effect.provideService(CurrentToolCatalog, { entries }))

    const results = yield* Effect.gen(function*() {
      const toolkit = yield* Toolkit.make(definition.tool)
      const stream = yield* toolkit.handle('run_javascript', { code: 'async () => null' })

      return yield* Stream.runCollect(stream)
    }).pipe(
      Effect.provideContext(captured),
      Effect.provideService(CurrentToolCatalog, {
        entries: [entries[0], { ...entries[1], nativeToolName: 'other_executor' }],
      }),
      Effect.provideService(ToolBroker, {
        outerCall: Effect.die('this program is not recorded'),
        openPass: () =>
          Effect.succeed({
            snapshot: Effect.succeed([]),
            invoke: () =>
              Ref.update(brokerCalls, (count) => count + 1).pipe(
                Effect.as({
                  _tag: 'ProgrammaticCallSuccess' as const,
                  index: 0,
                  encodedResult: 'unexpected',
                }),
              ),
          }),
      }),
    )

    expect(results[0]?.result).toMatchObject({
      result: {
        namespaces: [{ name: 'warehouse', methods: ['query'] }],
        hidden: {
          _tag: 'CodeHostCallFailure',
          error: {
            _tag: 'UnknownCodeModeMethod',
            message: 'The requested method is not available in this pass',
          },
        },
      },
    })
    expect(yield* Ref.get(brokerCalls)).toBe(0)
  }))

it.effect('serves each program the value its executor supplies', () =>
  Effect.gen(function*() {
    const definition = CodeMode.make('program_value_code_mode', {
      description: 'Run a program with an executor-supplied value',
      includeDeclarations: false,
      tools: { value: { read: ReadProgramValue } },
      programServices: [ProgramValue],
    })

    const values = yield* Ref.make<ReadonlyArray<string>>(['first', 'second'])
    const executorLayer = Layer.succeed(codeExecutor<ProgramValue>(), {
      execute: Effect.fnUntraced(function*() {
        const value = yield* Ref.modify(values, (held) => {
          const [head, ...tail] = held
          return [head ?? '', tail] as const
        })
        const host = yield* codeExecutionHost<ProgramValue>()
        const result = yield* host.call({
          namespace: 'value',
          method: 'read',
          argument: {},
        }).pipe(Effect.provideService(ProgramValue, value))

        return scriptedResult(hostCallValue(result))
      }),
    })

    const captured = yield* Layer.build(
      definition.handlers.pipe(
        Layer.provide(executorLayer),
        Layer.provide(
          Toolkit.make(ReadProgramValue).toLayer({
            read_program_value: () => ProgramValue,
          }),
        ),
      ),
    )

    const results = yield* Effect.gen(function*() {
      const first = yield* invokeDefinition(definition)
      const second = yield* invokeDefinition(definition)

      return [first, second] as const
    }).pipe(
      Effect.provideContext(captured),
      Effect.provideService(ToolBroker, invokingBrokerService),
    )

    expect(results[0][0]?.result).toMatchObject({ result: 'first' })
    expect(results[1][0]?.result).toMatchObject({ result: 'second' })
  }))

it.effect('keeps captured handler services over ambient executor services', () =>
  Effect.gen(function*() {
    const definition = CodeMode.make('captured_service_code_mode', {
      description: 'Run a program with a captured service and a supplied service',
      includeDeclarations: false,
      tools: { value: { read: ReadCapturedValue } },
      programServices: [ProgramValue],
    })

    const executorLayer = Layer.succeed(codeExecutor<ProgramValue>(), {
      execute: Effect.fnUntraced(function*() {
        const host = yield* codeExecutionHost<ProgramValue>()
        const result = yield* host.call({
          namespace: 'value',
          method: 'read',
          argument: {},
        }).pipe(
          Effect.provideService(ProgramValue, 'executor-value'),
          Effect.provideService(CapturedValue, 'executor-ambient'),
        )

        return scriptedResult(hostCallValue(result))
      }),
    })

    const captured = yield* Layer.build(
      definition.handlers.pipe(
        Layer.provide(executorLayer),
        Layer.provide(Layer.succeed(CapturedValue, 'captured-value')),
        Layer.provide(
          Toolkit.make(ReadCapturedValue).toLayer({
            read_captured_value: () => CapturedValue,
          }),
        ),
      ),
    )

    const results = yield* invokeDefinition(definition).pipe(
      Effect.provideContext(captured),
      Effect.provideService(ToolBroker, invokingBrokerService),
    )

    expect(results[0]?.result).toMatchObject({ result: 'captured-value' })
  }))

it.effect('opens the pass before a program with no declared services starts', () =>
  Effect.gen(function*() {
    const definition = CodeMode.make('default_open_code_mode', {
      description: 'Run a program without declared services',
      includeDeclarations: false,
      tools: { value: { read: ReadProgramValue } },
    })

    const opened = yield* Ref.make(false)
    const startedAfterOpen = yield* Ref.make(false)
    const executorLayer = Layer.succeed(CodeExecutor, {
      execute: Effect.fnUntraced(function*() {
        yield* Ref.set(startedAfterOpen, yield* Ref.get(opened))
        const host = yield* CodeExecutionHost
        const result = yield* host.call({
          namespace: 'value',
          method: 'read',
          argument: {},
        })

        return scriptedResult(hostCallValue(result))
      }),
    })

    const broker: ToolBrokerService = {
      outerCall: Effect.die('this program is not recorded'),
      openPass: (withHandler) => Ref.set(opened, true).pipe(Effect.andThen(invokingBroker(withHandler))),
    }

    const captured = yield* Layer.build(
      definition.handlers.pipe(
        Layer.provide(executorLayer),
        Layer.provide(Layer.succeed(ProgramValue, 'program-value')),
        Layer.provide(
          Toolkit.make(ReadProgramValue).toLayer({
            read_program_value: () => ProgramValue,
          }),
        ),
      ),
    )

    const results = yield* invokeDefinition(definition).pipe(
      Effect.provideContext(captured),
      Effect.provideService(ToolBroker, broker),
    )

    expect(yield* Ref.get(startedAfterOpen)).toBe(true)
    expect(results[0]?.result).toMatchObject({ result: 'program-value' })
  }))

it.effect('ends a default run before the program starts when opening fails', () =>
  Effect.gen(function*() {
    const definition = CodeMode.make('default_open_failure_code_mode', {
      description: 'Run a program whose default pass cannot open',
      includeDeclarations: false,
      tools: { value: { read: ReadProgramValue } },
    })

    const started = yield* Ref.make(false)
    const executorLayer = Layer.succeed(CodeExecutor, {
      execute: Effect.fnUntraced(function*() {
        yield* Ref.set(started, true)

        return scriptedResult('unexpected')
      }),
    })

    const failedBroker: ToolBrokerService = {
      outerCall: Effect.die('this program is not recorded'),
      openPass: () => Effect.fail(ToolBrokerConfigurationError.make({ message: 'The pass options are invalid' })),
    }

    const captured = yield* Layer.build(
      definition.handlers.pipe(
        Layer.provide(executorLayer),
        Layer.provide(Layer.succeed(ProgramValue, 'program-value')),
        Layer.provide(
          Toolkit.make(ReadProgramValue).toLayer({
            read_program_value: () => ProgramValue,
          }),
        ),
      ),
    )

    const results = yield* invokeDefinition(definition).pipe(
      Effect.provideContext(captured),
      Effect.provideService(ToolBroker, failedBroker),
    )

    expect(yield* Ref.get(started)).toBe(false)
    expect(results[0]?.isFailure).toBe(true)
    expect(results[0]?.result).toMatchObject({
      _tag: 'CodeModeFailure',
      errorTag: 'ToolBrokerConfigurationError',
    })
  }))

it.effect('ends the run when opening the pass fails and the program cannot catch it', () =>
  Effect.gen(function*() {
    const definition = CodeMode.make('opening_failure_code_mode', {
      description: 'Run a program whose pass cannot open',
      includeDeclarations: false,
      tools: { value: { read: ReadProgramValue } },
      programServices: [ProgramValue],
    })

    const continued = yield* Ref.make(false)
    const executorLayer = Layer.succeed(codeExecutor<ProgramValue>(), {
      execute: Effect.fnUntraced(function*() {
        const host = yield* codeExecutionHost<ProgramValue>()
        const result = yield* host.call({
          namespace: 'value',
          method: 'read',
          argument: {},
        }).pipe(Effect.provideService(ProgramValue, 'executor-value'))
        yield* Ref.set(continued, true)

        return scriptedResult(hostCallValue(result))
      }),
    })

    const failedBroker: ToolBrokerService = {
      outerCall: Effect.die('this program is not recorded'),
      openPass: () => Effect.fail(ToolBrokerUnavailableError.make({ message: 'The broker is unavailable' })),
    }

    const captured = yield* Layer.build(
      definition.handlers.pipe(
        Layer.provide(executorLayer),
        Layer.provide(
          Toolkit.make(ReadProgramValue).toLayer({
            read_program_value: () => ProgramValue,
          }),
        ),
      ),
    )

    const results = yield* invokeDefinition(definition).pipe(
      Effect.provideContext(captured),
      Effect.provideService(ToolBroker, failedBroker),
    )

    expect(yield* Ref.get(continued)).toBe(false)
    expect(results[0]?.isFailure).toBe(true)
    expect(results[0]?.result).toMatchObject({
      _tag: 'CodeModeFailure',
      errorTag: 'ToolBrokerUnavailableError',
    })
  }))

// ---------------------------------------------------------------------------
// Compile-time E/R proofs (change discipline: type tests whenever Agent or
// Effect AI composition changes).
// ---------------------------------------------------------------------------

type Equal<Left, Right> = (<T>() => T extends Left ? 1 : 2) extends <T>() => T extends Right ? 1 : 2 ? true : false

const typedDefinition = CodeMode.make('typed_code_mode', {
  description: 'typed',
  tools: { warehouse: { query: Query } },
})

class RedactionPolicy extends Context.Service<RedactionPolicy, string>()(
  'code-mode-types/RedactionPolicy',
) {}

const redactedDefinition = CodeMode.make('redacted_code_mode', {
  description: 'redacted',
  tools: { warehouse: { query: Query } },
  redactEgress: Effect.fnUntraced(function*(egress) {
    const result = yield* RedactionPolicy

    yield* Effect.addFinalizer(() => Effect.void)

    return { ...egress, result }
  }),
})

type LayerContext<L> = L extends Layer.Layer<infer _Out, infer _Error, infer R> ? R : never
type LayerRequirements = LayerContext<typeof typedDefinition.handlers>

// Disjoint namespaces must not erase Tools from the Layer requirements: the
// selected-tool union is computed per namespace, never by intersecting method
// keys across namespaces.
const Second = Tool.make('second_tool', {
  parameters: Schema.Struct({ key: Schema.String }),
  success: Schema.Struct({ ok: Schema.Boolean }),
}).annotate(ToolExecutionClass, 'readonly')

const disjointDefinition = CodeMode.make('disjoint_code_mode', {
  description: 'disjoint',
  tools: { warehouse: { query: Query }, other: { second: Second } },
})

type DisjointRequirements = LayerContext<typeof disjointDefinition.handlers>
type DisjointKeepsFirstHandler = Equal<
  Extract<DisjointRequirements, Tool.Handler<'query_warehouse'>>,
  Tool.Handler<'query_warehouse'>
>
type DisjointKeepsSecondHandler = Equal<
  Extract<DisjointRequirements, Tool.Handler<'second_tool'>>,
  Tool.Handler<'second_tool'>
>

export const verifyCapturesRedactionRequirementsInTheHandlerLayerWithNoNewToolRequirementsOrFailures = () => {
  const requirements: Equal<
    LayerContext<typeof redactedDefinition.handlers>,
    LayerRequirements | RedactionPolicy
  > = true

  const toolRequirements: Equal<
    Tool.HandlerServices<typeof redactedDefinition.tool>,
    Tool.HandlerServices<typeof typedDefinition.tool>
  > = true

  const errors: Equal<Layer.Error<typeof redactedDefinition.handlers>, never> = true

  void (requirements && toolRequirements && errors)
}

export const verifyCapturesReportCallbackRequirementsWithoutWideningToolErrorsOrRequirements = () => {
  const reported = CodeMode.make('reported', {
    description: 'd',
    tools: { ns: { call: Unannotated } },
    onPassExit: () => Effect.asVoid(RedactionPolicy),
  })

  const requirements: Equal<
    Extract<LayerContext<typeof reported.handlers>, RedactionPolicy>,
    RedactionPolicy
  > = true

  const errors: Equal<Layer.Error<typeof reported.handlers>, never> = true
  const toolRequirements: Equal<Tool.HandlerServices<typeof reported.tool>, ToolBroker> = true

  void (requirements && errors && toolRequirements)
}

export const verifyKeepsEverySelectedHandlerVisibleInRAcrossDisjointNamespaces = () => {
  const firstProof: DisjointKeepsFirstHandler = true
  const secondProof: DisjointKeepsSecondHandler = true

  void (firstProof && secondProof)
}
