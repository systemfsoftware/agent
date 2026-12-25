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

import { safeCauseDiagnostic } from './internal/boundary'
import { interpreterDigest, interpreterScript, interpreterWasmGzipBase64 } from './internal/code-interpreter.generated'
import {
  type InterpreterLimits,
  InterpreterOutcome,
  type InterpreterStep,
  type PendingCall,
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

const makeExecute = (
  options: DynamicWorkerCodeExecutorOptions,
  clock: Clock.Clock,
): CodeExecutorExecute =>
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

    const settled = yield* Queue.unbounded<Exit.Exit<SettledCall, CodeExecutionProtocolError | CodeOutputLimitError>>()
    const permits = yield* Semaphore.make(request.limits.maxHostCallConcurrency ?? 4)

    const settle = Effect.fnUntraced(
      function*(call: PendingCall) {
        const argument = decodeJsonPayload(call.argument)

        if (Option.isNone(argument)) {
          return yield* CodeExecutionProtocolError.make({
            implementation: dynamicWorkerImplementation,
            message: 'The interpreter returned a host call without a JSON argument',
          })
        }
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
        const encoded = encodeHostResultPayload(decoded.value)

        if (encoded === undefined || encoded.resultBytes > request.limits.maxHostCallResultBytes) {
          return yield* CodeOutputLimitError.make({
            implementation: dynamicWorkerImplementation,
            surface: 'host-call-result',
            limit: request.limits.maxHostCallResultBytes,
            observed: encoded?.resultBytes ?? 0,
            logs: [],
          })
        }

        return {
          id: call.id,
          succeeded: decoded.value._tag === 'CodeHostCallSuccess',
          payload: encoded.encodedPayload,
        }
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
      let running = 0
      let outcome = yield* step({
        _tag: 'start',
        expression: program.expression,
        namespaces: request.namespaces.map(({ name, methods }) => ({ name, methods })),
        limits,
      })

      while (outcome._tag === 'waiting') {
        yield* Effect.forEach(outcome.calls, (call) => Effect.forkScoped(settle(call)), { discard: true })
        running += outcome.calls.length
        // Nothing the host still runs can wake this program, so it would only wait out its deadline.
        if (running === 0) return yield* timedOut
        const exits = yield* Queue.takeAll(settled)

        running -= exits.length
        outcome = yield* step({
          _tag: 'resume',
          image: outcome.image,
          progress: outcome.progress,
          settled: yield* Effect.forEach(exits, (exit) => exit),
          limits,
        })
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

      return CodeExecutor.of({ execute: makeExecute(options, clock) })
    }),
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
}
