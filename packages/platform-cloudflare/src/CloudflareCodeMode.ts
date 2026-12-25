import {
  CodeExecutionHost,
  CodeExecutionProtocolError,
  type CodeExecutionRequest,
  CodeExecutionResourceUse,
  CodeExecutionResult,
  CodeExecutionTimeoutError,
  CodeExecutor,
  type CodeExecutorExecute,
  CodeExecutorStartError,
  CodeExecutorTerminatedError,
  CodeExecutorUnsupportedError,
  CodeHostCall,
  CodeHostCallLimitError,
  CodeHostCallResult,
  CodeOutputLimitError,
  CodeProgramFailedError,
  CodeSourceError,
} from '@systemfsoftware/agent/code-executor'
import {
  CodeEngineUpgradedError,
  CodeExecutionJournal,
  type PausedCall,
  type PausedCallState,
  type ProgramStoreError,
  ResumableCodeExecutor,
} from '@systemfsoftware/agent/paused-program'
import { SandboxImplementation } from '@systemfsoftware/agent/sandbox'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import type * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'

import { layer as programStoreLayer, type ProgramStorage } from './DurableProgramStore'
import { safeCauseDiagnostic } from './internal/boundary'
import { interpreterDigest, interpreterScript, interpreterWasmGzipBase64 } from './internal/code-interpreter.generated'
import {
  type InterpreterLimits,
  InterpreterOutcome,
  InterpreterProgress,
  type InterpreterStep,
  type SettledCall,
} from './internal/code-interpreter.schema'
import { normalizeCodeModeProgram } from './internal/CodeModeProgram'

/**
 * The Cloudflare `CodeExecutor` adapter. Programs run in QuickJS inside one fixed Dynamic Worker per
 * owner, so a new program never loads a new Worker. The Worker has `globalOutbound: null` and no
 * bindings or secrets, and keeps nothing: each step returns the saved program and the calls it waits
 * for, the host runs those calls, and the next step restores the program with their results. No RPC
 * stays open while a tool runs.
 */

/** QuickJS polls its interrupt handler about this often per millisecond of CPU on Workers. */
const POLLS_PER_CPU_MILLI = 10

/** A saved program crosses Workers RPC, which carries at most 32 MiB. */
const PROGRAM_MEMORY_BYTES = 24 * 1024 * 1024

const DEFAULT_CPU_MILLIS = 30_000

export const dynamicWorkerImplementation = SandboxImplementation.make({
  isolation: 'isolated',
  identity: 'cloudflare-dynamic-worker',
})

interface CodeInterpreterEntrypoint extends Rpc.WorkerEntrypointBranded {
  readonly step: (step: InterpreterStep) => Promise<unknown>
}

const encodeJsonPayload = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const decodeJsonPayload = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

const decodeInterpreterOutcome = (value: unknown) => {
  try {
    return Schema.decodeUnknownOption(InterpreterOutcome)(value)
  } catch {
    return Option.none<InterpreterOutcome>()
  }
}

const decodeHostCallResult = (value: unknown) => {
  try {
    return Schema.decodeUnknownOption(CodeHostCallResult)(value)
  } catch {
    return Option.none<CodeHostCallResult>()
  }
}

/** Dispose a Cloudflare RPC handle when the runtime supplies its untyped disposal hook. @internal */
export const disposeRpcHandle = (handle: unknown): Effect.Effect<void> =>
  Effect.try({
    try: () => {
      if ((typeof handle !== 'object' && typeof handle !== 'function') || handle === null) return
      if (!(Symbol.dispose in handle)) return
      const dispose = Reflect.get(handle, Symbol.dispose)

      if (typeof dispose === 'function') {
        Reflect.apply(dispose, handle, [])
      }
    },
    catch: (cause) => safeCauseDiagnostic(cause, 'The Cloudflare RPC disposal hook failed without a diagnostic'),
  }).pipe(
    Effect.catch((diagnostic) =>
      Effect.logWarning(`Cloudflare RPC handle disposal failed: ${diagnostic}`).pipe(
        Effect.ignoreCause,
      )
    ),
  )

/**
 * Project a host outcome to the plain JSON envelope the harness reads. A
 * `CodeExecutionHost` may return either real `CodeHostCallResult` instances
 * (the substitute and conformance kit) or plain-object equivalents (the Code
 * Mode capability's broker route), so this reads the shared fields rather than
 * `Schema.encodeSync`, which would reject a plain object.
 */
interface EncodedHostResultPayload {
  readonly encodedPayload: string
  readonly resultBytes: number
}

const encodeHostResultPayload = (
  outcome: CodeHostCallResult,
): EncodedHostResultPayload | undefined => {
  try {
    const payload = outcome._tag === 'CodeHostCallSuccess' ? outcome.value : outcome.error
    const encodedPayload = encodeJsonPayload(payload)

    return {
      encodedPayload,
      resultBytes: utf8ByteLength(encodedPayload),
    }
  } catch {
    return undefined
  }
}

const utf8ByteLength = (value: string): number => {
  let total = 0

  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0

    total += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
  }

  return total
}

/** Global names the interpreter owns. */
const reservedGlobals = new Set(['console'])

export interface DynamicWorkerCodeExecutorOptions {
  /** The `worker_loader` binding. */
  readonly loader: WorkerLoader
  /**
   * Who the programs belong to, such as a user or tenant id. Programs of one owner share one Worker;
   * programs of different owners never do.
   */
  readonly owner: string
  /** CPU the platform allows one step of a program; defaults to 30 seconds. */
  readonly cpuMillis?: number | undefined
  /** Compatibility date for dynamic workers; defaults to `2025-05-01`. */
  readonly compatibilityDate?: string | undefined
}

interface RestoredProgram {
  readonly image: Uint8Array
  readonly progress: InterpreterProgress
  readonly calls: ReadonlyArray<{ readonly call: PausedCall; readonly state: PausedCallState }>
}

/** What the executor records of a program, and the program it continues. */
interface ProgramRecord<E> {
  readonly restored: Effect.Effect<Option.Option<RestoredProgram>, E>
  readonly pause: (pause: {
    readonly image: Uint8Array
    readonly progress: InterpreterProgress
    readonly added: ReadonlyArray<PausedCall>
    readonly delivered: ReadonlyArray<number>
  }) => Effect.Effect<void, E>
  readonly start: (call: PausedCall) => Effect.Effect<void, E>
  readonly settle: (id: number, result: CodeHostCallResult) => Effect.Effect<void, E>
}

const unrecorded: ProgramRecord<never> = {
  restored: Effect.succeedNone,
  pause: () => Effect.void,
  start: () => Effect.void,
  settle: () => Effect.void,
}

const engineUpgraded = CodeEngineUpgradedError.make({
  message:
    'The program engine was updated while this program waited, so the program cannot continue. Its finished calls stay done. Write a program for what is left.',
})

const recordedIn = (
  journal: CodeExecutionJournal['Service'],
): ProgramRecord<CodeEngineUpgradedError | ProgramStoreError> => ({
  restored: Effect.transposeOption(
    Option.map(journal.restored, ({ engine, image, progress, calls }) =>
      engine === interpreterDigest
        ? Schema.decodeUnknownEffect(InterpreterProgress)(progress).pipe(
          Effect.mapBoth({
            onFailure: () => engineUpgraded,
            onSuccess: (known) => ({ image, progress: known, calls }),
          }),
        )
        : Effect.fail(engineUpgraded)),
  ),
  pause: (pause) => journal.pause({ engine: interpreterDigest, ...pause }),
  start: journal.start,
  settle: (id, result) => journal.settle({ id, result }),
})

const runProgram = <E>(
  options: DynamicWorkerCodeExecutorOptions,
  clock: Clock.Clock,
  record: ProgramRecord<E>,
) =>
  Effect.fnUntraced(function*(request: CodeExecutionRequest) {
    if (request.network._tag !== 'NetworkDisabled') {
      return yield* CodeExecutorUnsupportedError.make({
        implementation: dynamicWorkerImplementation,
        feature: 'network',
        message:
          'The Dynamic Worker executor denies all egress with globalOutbound: null; an allowlist is not supported in the first slice',
      })
    }
    const sourceBytes = utf8ByteLength(request.source)

    if (sourceBytes > request.limits.maxSourceBytes) {
      return yield* CodeSourceError.make({
        implementation: dynamicWorkerImplementation,
        reason: 'oversized',
        message: `Source is ${sourceBytes} bytes; the request allows ${request.limits.maxSourceBytes}`,
      })
    }
    const program = normalizeCodeModeProgram(request.source)

    if (program._tag === 'Invalid') {
      return yield* CodeSourceError.make({
        implementation: dynamicWorkerImplementation,
        reason: 'invalid',
        message: program.message,
      })
    }
    for (const namespace of request.namespaces) {
      if (reservedGlobals.has(namespace.name)) {
        return yield* CodeExecutorUnsupportedError.make({
          implementation: dynamicWorkerImplementation,
          feature: 'namespaces',
          message: `Namespace ${namespace.name} collides with an interpreter global`,
        })
      }
    }
    const host = yield* CodeExecutionHost

    const startedAt = clock.monotonicTimeNanosUnsafe()
    const limits: InterpreterLimits = {
      maxLogBytes: request.limits.maxLogBytes,
      maxResultBytes: request.limits.maxResultBytes,
      maxHostCalls: request.limits.maxHostCalls,
      maxHostCallArgumentBytes: request.limits.maxHostCallArgumentBytes,
      maxInterruptPolls: (request.limits.cpuMillis ?? Math.ceil(Duration.toMillis(request.limits.maxWallTime))) *
        POLLS_PER_CPU_MILLI,
      memoryBytes: PROGRAM_MEMORY_BYTES,
    }

    const interpreter = yield* openInterpreter(options, request.limits.maxWallTime)

    const step = (input: InterpreterStep) =>
      Effect.tryPromise({
        try: () => interpreter.step(input),
        catch: (cause) => classifyWorkerFailure(cause, request.limits.maxWallTime),
      }).pipe(
        Effect.flatMap((raw) =>
          Option.match(decodeInterpreterOutcome(raw), {
            onNone: () =>
              CodeExecutionProtocolError.make({
                implementation: dynamicWorkerImplementation,
                message: 'The interpreter returned a value outside its schema',
              }),
            onSome: Effect.succeed,
          })
        ),
      )

    const settled = yield* Queue.unbounded<
      Exit.Exit<SettledCall, CodeExecutionProtocolError | CodeOutputLimitError | E>
    >()
    const permits = yield* Semaphore.make(request.limits.maxHostCallConcurrency ?? 4)

    const settledCallOf = (id: number, result: CodeHostCallResult) => {
      const encoded = encodeHostResultPayload(result)

      return encoded === undefined || encoded.resultBytes > request.limits.maxHostCallResultBytes
        ? Effect.fail(
          CodeOutputLimitError.make({
            implementation: dynamicWorkerImplementation,
            surface: 'host-call-result',
            limit: request.limits.maxHostCallResultBytes,
            observed: encoded?.resultBytes ?? 0,
            logs: [],
          }),
        )
        : Effect.succeed({ id, succeeded: result._tag === 'CodeHostCallSuccess', payload: encoded.encodedPayload })
    }

    const settle = Effect.fnUntraced(
      function*({ call, state }: { readonly call: PausedCall; readonly state: PausedCallState }) {
        if (state._tag === 'Settled') return yield* settledCallOf(call.id, state.result)
        const argument = decodeJsonPayload(call.argument)

        if (Option.isNone(argument)) {
          return yield* CodeExecutionProtocolError.make({
            implementation: dynamicWorkerImplementation,
            message: 'The interpreter returned a host call without a JSON argument',
          })
        }
        yield* record.start(call)
        const outcome = yield* host.call(
          CodeHostCall.make({ namespace: call.namespace, method: call.method, argument: argument.value }),
        )
        const decoded = decodeHostCallResult(outcome)

        if (Option.isNone(decoded)) {
          return yield* CodeExecutionProtocolError.make({
            implementation: dynamicWorkerImplementation,
            message: 'The execution host returned a value outside the CodeHostCallResult schema',
          })
        }
        const settledCall = yield* settledCallOf(call.id, decoded.value)

        yield* record.settle(call.id, decoded.value)

        return settledCall
      },
      (serving) => permits.withPermit(serving),
      Effect.exit,
      Effect.flatMap((exit) => Queue.offer(settled, exit)),
    )

    const timedOut = CodeExecutionTimeoutError.make({
      implementation: dynamicWorkerImplementation,
      kind: 'wall-clock',
      maxWallTime: request.limits.maxWallTime,
      logs: [],
    })

    const finished = yield* Effect.gen(function*() {
      const restored = Option.getOrUndefined(yield* record.restored)
      let running = 0
      let delivered: ReadonlyArray<number> = []
      let waiting = restored?.calls ?? []

      let outcome: InterpreterOutcome = restored === undefined
        ? yield* step({
          _tag: 'start',
          expression: program.expression,
          namespaces: request.namespaces.map(({ name, methods }) => ({ name, methods })),
          limits,
        })
        : { _tag: 'waiting', image: restored.image, progress: restored.progress, calls: [] }

      while (outcome._tag === 'waiting') {
        if (outcome.calls.length > 0 || delivered.length > 0) {
          yield* record.pause({
            image: outcome.image,
            progress: outcome.progress,
            added: outcome.calls,
            delivered,
          })
          waiting = outcome.calls.map((call) => ({ call, state: { _tag: 'Pending' } }))
        }
        yield* Effect.forEach(waiting, (call) => Effect.forkScoped(settle(call)), { discard: true })
        running += waiting.length
        waiting = []
        // Nothing the host still runs can wake this program, so it would only wait out its deadline.
        if (running === 0) return yield* timedOut
        const exits = yield* Queue.takeAll(settled)

        running -= exits.length
        const results = yield* Effect.forEach(exits, (exit) => exit)

        outcome = yield* step({
          _tag: 'resume',
          image: outcome.image,
          progress: outcome.progress,
          settled: results,
          limits,
        })
        delivered = results.map(({ id }) => id)
      }

      return outcome
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({ duration: request.limits.maxWallTime, orElse: () => timedOut }),
    )

    switch (finished._tag) {
      case 'completed': {
        const resultBytes = utf8ByteLength(finished.text)

        if (resultBytes > request.limits.maxResultBytes) {
          return yield* CodeOutputLimitError.make({
            implementation: dynamicWorkerImplementation,
            surface: 'result',
            limit: request.limits.maxResultBytes,
            observed: resultBytes,
            logs: finished.progress.logs,
          })
        }
        const value = decodeJsonPayload(finished.text)

        if (Option.isNone(value)) {
          return yield* CodeExecutionProtocolError.make({
            implementation: dynamicWorkerImplementation,
            message: 'The interpreter returned a result that is not JSON',
          })
        }
        const finishedAt = clock.monotonicTimeNanosUnsafe()

        return CodeExecutionResult.make({
          implementation: dynamicWorkerImplementation,
          value: value.value,
          logs: finished.progress.logs,
          resourceUse: CodeExecutionResourceUse.make({
            wallTime: Duration.nanos(finishedAt > startedAt ? finishedAt - startedAt : 0n),
            hostCalls: finished.progress.hostCalls,
            logBytes: finished.progress.logBytes,
            resultBytes,
          }),
        })
      }
      case 'source-invalid': {
        return yield* CodeSourceError.make({
          implementation: dynamicWorkerImplementation,
          reason: 'invalid',
          message: finished.message,
        })
      }
      case 'source-not-a-function': {
        return yield* CodeSourceError.make({
          implementation: dynamicWorkerImplementation,
          reason: 'not-a-function',
          message: `The source expression evaluated to ${finished.actual}; it must evaluate to one async function`,
        })
      }
      case 'program-failed': {
        return yield* CodeProgramFailedError.make({
          implementation: dynamicWorkerImplementation,
          reason: finished.reason,
          thrown: finished.thrown,
          message: finished.message.slice(0, 8_000),
          logs: finished.progress.logs,
        })
      }
      case 'log-limit': {
        return yield* CodeOutputLimitError.make({
          implementation: dynamicWorkerImplementation,
          surface: 'logs',
          limit: request.limits.maxLogBytes,
          observed: finished.observed,
          logs: finished.progress.logs,
        })
      }
      case 'argument-limit': {
        return yield* CodeOutputLimitError.make({
          implementation: dynamicWorkerImplementation,
          surface: 'host-call-argument',
          limit: request.limits.maxHostCallArgumentBytes,
          observed: finished.observed,
          logs: finished.progress.logs,
        })
      }
      case 'host-call-limit': {
        return yield* CodeHostCallLimitError.make({
          implementation: dynamicWorkerImplementation,
          limit: request.limits.maxHostCalls,
          logs: finished.progress.logs,
        })
      }
      case 'cpu-limit': {
        return yield* CodeExecutionTimeoutError.make({
          implementation: dynamicWorkerImplementation,
          kind: 'cpu',
          maxWallTime: request.limits.maxWallTime,
          logs: finished.progress.logs,
        })
      }
    }
  })

const inflateWasm = (): Promise<ArrayBuffer> => {
  const gzipped = Uint8Array.from(atob(interpreterWasmGzipBase64), (character) => character.charCodeAt(0))

  return new Response(new Blob([gzipped]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
}

/**
 * Open the owner's interpreter. Cloudflare bills each distinct id and code once a day, so the id
 * names everything the code depends on and nothing about the program.
 */
const openInterpreter = Effect.fnUntraced(
  function*(options: DynamicWorkerCodeExecutorOptions, maxWallTime: Duration.Duration) {
    const compatibilityDate = options.compatibilityDate ?? '2025-05-01'
    const cpuMs = options.cpuMillis ?? DEFAULT_CPU_MILLIS
    const id = `code-interpreter:${interpreterDigest}:${compatibilityDate}:${cpuMs}:${options.owner}`

    const worker = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          // No `allowExperimental`: deployed callers cannot set the flag it needs.
          options.loader.get(id, async (): Promise<WorkerLoaderWorkerCode> => ({
            compatibilityDate,
            mainModule: 'interpreter.js',
            modules: { 'interpreter.js': interpreterScript, 'quickjs.wasm': { wasm: await inflateWasm() } },
            env: {},
            globalOutbound: null,
            limits: { cpuMs },
          })),
        catch: (cause) => classifyWorkerFailure(cause, maxWallTime),
      }),
      disposeRpcHandle,
    )

    return yield* Effect.acquireRelease(
      Effect.try({
        try: () => worker.getEntrypoint<CodeInterpreterEntrypoint>(),
        catch: (cause) => classifyWorkerFailure(cause, maxWallTime),
      }),
      disposeRpcHandle,
    )
  },
)

/**
 * Expected worker-level failures map into the typed union with bounded
 * diagnostics; anything unrecognized stays a start/termination error rather
 * than a fabricated program result.
 */
const classifyWorkerFailure = (
  cause: unknown,
  maxWallTime: Duration.Duration,
):
  | CodeExecutionTimeoutError
  | CodeExecutorTerminatedError
  | CodeExecutorStartError =>
{
  const text = safeCauseDiagnostic(cause, '[unserializable worker failure]')

  if (/cpu/i.test(text)) {
    return CodeExecutionTimeoutError.make({
      implementation: dynamicWorkerImplementation,
      kind: 'cpu',
      maxWallTime,
      logs: [],
    })
  }
  if (/failed to start worker/i.test(text)) {
    return CodeExecutorStartError.make({
      implementation: dynamicWorkerImplementation,
      message: text.slice(0, 8_000),
      cause,
    })
  }

  return CodeExecutorTerminatedError.make({
    implementation: dynamicWorkerImplementation,
    message: text.slice(0, 8_000),
  })
}

/** Layer building the Dynamic Worker `CodeExecutor` from resolved bindings. */
export const dynamicWorkerCodeExecutorLayer = (
  options: DynamicWorkerCodeExecutorOptions,
): Layer.Layer<CodeExecutor> =>
  Layer.effect(
    CodeExecutor,
    Effect.gen(function*() {
      const clock = yield* Clock.Clock

      const execute: CodeExecutorExecute = runProgram(options, clock, unrecorded)

      return CodeExecutor.of({ execute })
    }),
  )

/** The executor for `CodeMode.resumable`: the same interpreter Worker, with every step recorded. */
export const resumableCodeExecutorLayer = (
  options: DynamicWorkerCodeExecutorOptions,
): Layer.Layer<ResumableCodeExecutor> =>
  Layer.effect(
    ResumableCodeExecutor,
    Effect.map(Clock.Clock, (clock) =>
      ResumableCodeExecutor.of({
        execute: (request) =>
          Effect.flatMap(CodeExecutionJournal, (journal) => runProgram(options, clock, recordedIn(journal))(request)),
      })),
  )

/** Assemble Code Mode handlers with the isolated interpreter Worker. */
export const CloudflareCodeMode = {
  /**
   * Provide the selected tool handlers at construction, where Code Mode captures them.
   * Their errors and remaining dependencies stay visible. The definition still owns the
   * allowlist and limits; the runtime supplies the live Tool broker for each scoped pass.
   */
  layer: <A, E, R, Handlers, HandlerError, HandlerRequirements>(
    definition: { readonly handlers: Layer.Layer<A, E, R> },
    options: DynamicWorkerCodeExecutorOptions & {
      readonly handlers: Layer.Layer<Handlers, HandlerError, HandlerRequirements>
    },
  ) =>
    definition.handlers.pipe(
      Layer.provide(options.handlers),
      Layer.provide(dynamicWorkerCodeExecutorLayer(options)),
    ),

  /** The same for `CodeMode.resumable`. `storage` belongs to the Durable Object that runs the Agent. */
  resumableLayer: <A, E, R, Handlers, HandlerError, HandlerRequirements>(
    definition: { readonly handlers: Layer.Layer<A, E, R> },
    options: DynamicWorkerCodeExecutorOptions & {
      readonly storage: ProgramStorage
      readonly handlers: Layer.Layer<Handlers, HandlerError, HandlerRequirements>
    },
  ) =>
    definition.handlers.pipe(
      Layer.provide(options.handlers),
      Layer.provide(resumableCodeExecutorLayer(options)),
      Layer.provide(programStoreLayer(options.storage)),
    ),
}
