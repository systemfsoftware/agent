import {
  type CodeExecutionError,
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
  type JsIdentifier,
} from '@systemfsoftware/agent/code-executor'
import { SANDBOX_DIAGNOSTIC_MAX_LENGTH, SandboxImplementation } from '@systemfsoftware/agent/sandbox'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as HashSet from 'effect/HashSet'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as Random from 'effect/Random'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import type { ExecEvent, ExecHandle, ExecSink, Sandbox as MicroSandbox } from 'microsandbox'

import { codeExecutorGuestSource } from './internal/code-executor-guest'
import {
  type GuestCall,
  type GuestConfig,
  GuestConfig as GuestConfigSchema,
  GuestMessage,
  type GuestOutcome,
  type GuestResponse,
  GuestResponse as GuestResponseSchema,
} from './internal/code-executor.schema'

export const microVmCodeExecutorImplementation = SandboxImplementation.make({
  isolation: 'isolated',
  identity: 'bun-microvm-javascript',
})

const GUEST_DIR = '/opt/code-executor'
const GUEST_HARNESS_PATH = `${GUEST_DIR}/harness.mjs`
const GUEST_CONFIG_PATH = `${GUEST_DIR}/pass.json`
const GUEST_SCRATCH = '/scratch'
const SCRATCH_UID = 65_534
const SCRATCH_GID = 65_534
const GUEST_USER = `${SCRATCH_UID}:${SCRATCH_GID}`
const DEFAULT_SCRATCH_MIB = 64
const DEFAULT_IMAGE = 'oven/bun:1-alpine'
const PROVISION_SCRIPT =
  `chown ${SCRATCH_UID}:${SCRATCH_GID} ${GUEST_SCRATCH} && chmod 700 ${GUEST_SCRATCH} && mount -o remount,ro / && mount -o remount,ro /dev/shm`
const GUEST_READY_TIMEOUT = Duration.seconds(60)
const MAX_PROTOCOL_LINE_BYTES = 16 * 1024 * 1024
const RESERVED_NAMESPACE = 'console'

const reservedNamespaces = HashSet.fromIterable([RESERVED_NAMESPACE])
const decodeGuestLine = Schema.decodeUnknownOption(Schema.fromJsonString(GuestMessage))
const encodeGuestResponse = Schema.encodeOption(Schema.fromJsonString(GuestResponseSchema))
const encodeGuestConfig = Schema.encodeOption(Schema.fromJsonString(GuestConfigSchema))
const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Json))

const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).byteLength

const boundedMessage = (value: string): string => value.slice(0, SANDBOX_DIAGNOSTIC_MAX_LENGTH)

const jsonText = (value: Schema.Json): Option.Option<string> => encodeJson(value)

const protocolError = (message: string): CodeExecutionProtocolError =>
  CodeExecutionProtocolError.make({
    implementation: microVmCodeExecutorImplementation,
    message: boundedMessage(message),
  })

const terminatedError = (detail: string): CodeExecutorTerminatedError =>
  CodeExecutorTerminatedError.make({
    implementation: microVmCodeExecutorImplementation,
    message: boundedMessage(`The guest harness stopped without a program result: ${detail}`),
  })

const startError = (message: string): CodeExecutorStartError =>
  CodeExecutorStartError.make({
    implementation: microVmCodeExecutorImplementation,
    message: boundedMessage(message),
  })

const unsupported = (
  feature: 'network' | 'cpu-limit' | 'namespaces',
  message: string,
): CodeExecutorUnsupportedError =>
  CodeExecutorUnsupportedError.make({
    implementation: microVmCodeExecutorImplementation,
    feature,
    message,
  })

export interface ReadOnlyMount {
  readonly host: string
  readonly guest: string
}

export interface MicroVmCodeExecutorOptions {
  readonly image?: string
  readonly scratchMiB?: number
  readonly readOnlyMounts?: ReadonlyArray<ReadOnlyMount>
}

const checkNetwork = (
  request: CodeExecutionRequest,
): Effect.Effect<void, CodeExecutorUnsupportedError> =>
  Match.value(request.network).pipe(
    Match.tag('NetworkDisabled', () => Effect.void),
    Match.tag('NetworkAllowlist', () =>
      Effect.fail(
        unsupported(
          'network',
          'The microVM executor boots with its network device disabled; it cannot enforce an egress allowlist, so only NetworkDisabled is accepted',
        ),
      )),
    Match.exhaustive,
  )

const checkCpu = (
  request: CodeExecutionRequest,
): Effect.Effect<void, CodeExecutorUnsupportedError> =>
  request.limits.cpuMillis === undefined
    ? Effect.void
    : Effect.fail(
      unsupported(
        'cpu-limit',
        'A microVM exposes a vCPU count, not a CPU-millisecond budget; this executor cannot enforce cpuMillis',
      ),
    )

const reservedCollision = (name: JsIdentifier): string | undefined =>
  HashSet.has(reservedNamespaces, name) ? 'the harness console' : undefined

const duplicateCollision = (
  seen: HashSet.HashSet<string>,
  name: JsIdentifier,
): string | undefined => HashSet.has(seen, name) ? 'another namespace' : undefined

const collisionOf = (
  seen: HashSet.HashSet<string>,
  name: JsIdentifier,
): string | undefined => {
  const reserved = reservedCollision(name)

  return reserved === undefined ? duplicateCollision(seen, name) : reserved
}

const refuseCollision = (
  name: JsIdentifier,
  collision: string | undefined,
): Effect.Effect<void, CodeExecutorUnsupportedError> =>
  collision === undefined
    ? Effect.void
    : Effect.fail(unsupported('namespaces', `Namespace ${name} collides with ${collision}`))

const checkNamespaces = (
  request: CodeExecutionRequest,
): Effect.Effect<void, CodeExecutorUnsupportedError> =>
  Effect.gen(function*() {
    let seen = HashSet.empty<string>()

    for (const namespace of request.namespaces) {
      yield* refuseCollision(namespace.name, collisionOf(seen, namespace.name))
      seen = HashSet.add(seen, namespace.name)
    }
  })

const checkSourceSize = (
  request: CodeExecutionRequest,
): Effect.Effect<void, CodeSourceError> =>
  Effect.gen(function*() {
    const sourceBytes = utf8ByteLength(request.source)

    if (sourceBytes <= request.limits.maxSourceBytes) return
    return yield* CodeSourceError.make({
      implementation: microVmCodeExecutorImplementation,
      reason: 'oversized',
      message: boundedMessage(
        `Source is ${sourceBytes} bytes; the request allows ${request.limits.maxSourceBytes}`,
      ),
    })
  })

const validateRequest = (
  request: CodeExecutionRequest,
): Effect.Effect<void, CodeExecutorUnsupportedError | CodeSourceError> =>
  Effect.gen(function*() {
    yield* checkNetwork(request)
    yield* checkCpu(request)
    yield* checkNamespaces(request)
    yield* checkSourceSize(request)
  })

interface GuestPatch {
  mkdir(path: string, opts?: { readonly mode?: number }): GuestPatch
  text(path: string, content: string, opts?: { readonly mode?: number }): GuestPatch
}

interface SandboxSetup {
  readonly image: string
  readonly scratchMiB: number
  readonly readOnlyMounts: ReadonlyArray<ReadOnlyMount>
}

interface GuestProcess {
  readonly handle: ExecHandle
  readonly sink: ExecSink
}

interface PassCounter {
  calls: number
}

let sandboxSequence = 0

const nextSandboxName = (entropy: number, second: number): string => {
  sandboxSequence += 1

  return `agent-code-executor-${entropy}-${second}-${sandboxSequence}`
}

const imageOf = (options: MicroVmCodeExecutorOptions): string => options.image ?? DEFAULT_IMAGE
const scratchOf = (options: MicroVmCodeExecutorOptions): number => options.scratchMiB ?? DEFAULT_SCRATCH_MIB
const mountsOf = (options: MicroVmCodeExecutorOptions): ReadonlyArray<ReadOnlyMount> => options.readOnlyMounts ?? []

const setupOf = (options: MicroVmCodeExecutorOptions): SandboxSetup => ({
  image: imageOf(options),
  scratchMiB: scratchOf(options),
  readOnlyMounts: mountsOf(options),
})

const guestPatch = (configText: string) => (patch: GuestPatch): GuestPatch =>
  patch
    .mkdir('/opt', { mode: 0o755 })
    .mkdir(GUEST_DIR, { mode: 0o755 })
    .text(GUEST_HARNESS_PATH, codeExecutorGuestSource, { mode: 0o444 })
    .text(GUEST_CONFIG_PATH, configText, { mode: 0o444 })

interface GuestPackageMount {
  tmpfs(): GuestPackageMount
  size(mib: number): GuestPackageMount
  bind(host: string): GuestPackageMount
  readonly(): GuestPackageMount
  noexec(): GuestPackageMount
  nosuid(): GuestPackageMount
  nodev(): GuestPackageMount
}

const createSandbox = async (
  config: GuestConfig,
  setup: SandboxSetup,
  name: string,
): Promise<MicroSandbox> => {
  const { Sandbox } = await import('microsandbox')

  const configText = Option.getOrElse(encodeGuestConfig(config), () => '')
  const builder = Sandbox.builder(name)
    .image(setup.image)
    .ephemeral(true)
    .disableNetwork()
    .volume(GUEST_SCRATCH, (mount: GuestPackageMount) => mount.tmpfs().size(setup.scratchMiB))
    .patch(guestPatch(configText))

  for (const mount of setup.readOnlyMounts) {
    builder.volume(
      mount.guest,
      (volume: GuestPackageMount) => volume.bind(mount.host).readonly().noexec().nosuid().nodev(),
    )
  }

  return await builder.create()
}

const launchSandbox = (
  config: GuestConfig,
  setup: SandboxSetup,
  name: string,
): Effect.Effect<MicroSandbox, CodeExecutorStartError> =>
  Effect.tryPromise({
    try: () => createSandbox(config, setup, name),
    catch: (cause) =>
      startError(
        cause instanceof Error ? `The microVM could not start: ${cause.message}` : 'The microVM could not start',
      ),
  })

const provisionSandbox = (sandbox: MicroSandbox): Effect.Effect<void, CodeExecutorStartError> =>
  Effect.tryPromise({
    try: async () => {
      const result = await sandbox.exec('sh', ['-c', PROVISION_SCRIPT])

      if (result.code !== 0) {
        throw new Error(`provisioning exited ${result.code}: ${result.stderr()}`)
      }
    },
    catch: (cause) =>
      startError(
        cause instanceof Error
          ? `The microVM could not be sealed: ${cause.message}`
          : 'The microVM could not be sealed',
      ),
  })

const stopSandbox = (sandbox: MicroSandbox): Effect.Effect<void> =>
  Effect.tryPromise({
    try: () => sandbox.destroy({ force: true }),
    catch: () => 'the microVM teardown failed',
  }).pipe(Effect.ignore)

const openGuestProcess = (sandbox: MicroSandbox): Effect.Effect<GuestProcess, CodeExecutorStartError> =>
  Effect.gen(function*() {
    const handle = yield* Effect.tryPromise({
      try: () =>
        sandbox.execStreamWith('bun', (builder) =>
          builder
            .arg(GUEST_HARNESS_PATH)
            .arg(GUEST_CONFIG_PATH)
            .cwd(GUEST_SCRATCH)
            .user(GUEST_USER)
            .env('HOME', GUEST_SCRATCH)
            .env('TMPDIR', GUEST_SCRATCH)
            .stdinPipe()),
      catch: () => startError('The guest harness could not start'),
    })
    const sink = yield* Effect.tryPromise({
      try: () => handle.takeStdin(),
      catch: () => startError('The guest harness stdin could not be opened'),
    })

    if (sink === null) return yield* startError('The guest harness stdin is unavailable')
    return { handle, sink }
  })

const guestConfigOf = (request: CodeExecutionRequest): GuestConfig => ({
  source: request.source,
  namespaces: request.namespaces.map((namespace) => ({
    name: namespace.name,
    methods: namespace.methods,
  })),
  limits: {
    maxLogBytes: request.limits.maxLogBytes,
    maxResultBytes: request.limits.maxResultBytes,
    maxHostCallArgumentBytes: request.limits.maxHostCallArgumentBytes,
  },
})

const hostCallLimit = (request: CodeExecutionRequest): CodeHostCallLimitError =>
  CodeHostCallLimitError.make({
    implementation: microVmCodeExecutorImplementation,
    limit: request.limits.maxHostCalls,
    logs: [],
  })

const surfaceLimit = (
  request: CodeExecutionRequest,
): Record<'logs' | 'result' | 'host-call-argument' | 'host-call-result', number> => ({
  logs: request.limits.maxLogBytes,
  result: request.limits.maxResultBytes,
  'host-call-argument': request.limits.maxHostCallArgumentBytes,
  'host-call-result': request.limits.maxHostCallResultBytes,
})

const outputLimit = (
  surface: 'logs' | 'result' | 'host-call-argument' | 'host-call-result',
  request: CodeExecutionRequest,
  observed: number,
): CodeOutputLimitError =>
  CodeOutputLimitError.make({
    implementation: microVmCodeExecutorImplementation,
    surface,
    limit: surfaceLimit(request)[surface],
    observed,
    logs: [],
  })

interface PassContext {
  readonly request: CodeExecutionRequest
  readonly host: CodeExecutionHost['Service']
  readonly process: GuestProcess
  readonly ready: Deferred.Deferred<void, CodeExecutionError>
  readonly terminal: Deferred.Deferred<GuestOutcome, CodeExecutionError>
  readonly hostCalls: Queue.Queue<GuestCall>
  readonly writePermit: Semaphore.Semaphore
  readonly counter: PassCounter
  readonly failPass: (error: CodeExecutionError) => Effect.Effect<void>
}

const makeFailPass = (
  ready: Deferred.Deferred<void, CodeExecutionError>,
  terminal: Deferred.Deferred<GuestOutcome, CodeExecutionError>,
) =>
(error: CodeExecutionError): Effect.Effect<void> =>
  Deferred.fail(terminal, error).pipe(
    Effect.andThen(Deferred.fail(ready, error)),
    Effect.asVoid,
  )

const routeMessage = (context: PassContext, message: typeof GuestMessage.Type): Effect.Effect<void> =>
  Match.value(message).pipe(
    Match.discriminator('t')('call', (call) => Queue.offer(context.hostCalls, call).pipe(Effect.asVoid)),
    Match.discriminator('t')('ready', () => Deferred.succeed(context.ready, undefined).pipe(Effect.asVoid)),
    Match.discriminator('t')('completed', (outcome) => Deferred.succeed(context.terminal, outcome).pipe(Effect.asVoid)),
    Match.discriminator('t')('failed', (outcome) => Deferred.succeed(context.terminal, outcome).pipe(Effect.asVoid)),
    Match.discriminator('t')(
      'source-invalid',
      (outcome) => Deferred.succeed(context.terminal, outcome).pipe(Effect.asVoid),
    ),
    Match.discriminator('t')(
      'source-not-a-function',
      (outcome) => Deferred.succeed(context.terminal, outcome).pipe(Effect.asVoid),
    ),
    Match.discriminator('t')('log-limit', (outcome) => Deferred.succeed(context.terminal, outcome).pipe(Effect.asVoid)),
    Match.discriminator('t')(
      'result-limit',
      (outcome) => Deferred.succeed(context.terminal, outcome).pipe(Effect.asVoid),
    ),
    Match.exhaustive,
  )

const handleLine = (context: PassContext, text: string): Effect.Effect<void> =>
  Effect.gen(function*() {
    const message = decodeGuestLine(text)

    if (Option.isNone(message)) {
      return yield* context.failPass(protocolError('The guest produced a value outside the pass protocol'))
    }
    yield* routeMessage(context, message.value)
  })

const consumeLine = (context: PassContext, text: string): Effect.Effect<void> =>
  text === '' ? Effect.void : handleLine(context, text)

const drainLines = (context: PassContext, state: { line: string }): Effect.Effect<void> =>
  Effect.gen(function*() {
    let index = state.line.indexOf('\n')

    while (index >= 0) {
      const complete = state.line.slice(0, index)
      state.line = state.line.slice(index + 1)
      yield* consumeLine(context, complete)
      index = state.line.indexOf('\n')
    }
  })

const appendStdout = (context: PassContext, state: ReadState, data: Uint8Array): Effect.Effect<void> =>
  Effect.gen(function*() {
    state.line += state.decoder.decode(data, { stream: true })

    if (state.line.length > MAX_PROTOCOL_LINE_BYTES) {
      return yield* context.failPass(protocolError('The guest exceeded the pass protocol line bound'))
    }
    yield* drainLines(context, state)
  })

const appendStderr = (state: ReadState, data: Uint8Array): Effect.Effect<void> =>
  Effect.sync(() => {
    state.stderr = (state.stderr + state.decoder.decode(data, { stream: true })).slice(
      -SANDBOX_DIAGNOSTIC_MAX_LENGTH,
    )
  })

const applyEvent = (context: PassContext, state: ReadState, event: ExecEvent): Effect.Effect<void> =>
  Match.value(event).pipe(
    Match.discriminator('kind')('started', () => Effect.void),
    Match.discriminator('kind')('stdout', (chunk) => appendStdout(context, state, chunk.data)),
    Match.discriminator('kind')('stderr', (chunk) => appendStderr(state, chunk.data)),
    Match.discriminator('kind')('exited', (exit) =>
      Effect.sync(() => {
        state.exitCode = exit.code
      })),
    Match.exhaustive,
  )

const exitDetail = (state: ReadState): string =>
  state.exitCode === undefined ? 'the event stream closed' : `exit ${state.exitCode} ${state.stderr}`

const finishRead = (context: PassContext, state: ReadState): Effect.Effect<void> =>
  Effect.gen(function*() {
    const done = yield* Deferred.isDone(context.terminal)

    if (done) return
    yield* context.failPass(terminatedError(exitDetail(state)))
  })

const nextEvent = (context: PassContext, handle: ExecHandle): Effect.Effect<ExecEvent | null> =>
  Effect.tryPromise({
    try: () => handle.recv(),
    catch: () => 'the event stream failed',
  }).pipe(Effect.catch((detail) => context.failPass(terminatedError(detail)).pipe(Effect.as(null))))

interface ReadState {
  line: string
  stderr: string
  exitCode: number | undefined
  readonly decoder: TextDecoder
}

const readEvents = (context: PassContext, handle: ExecHandle): Effect.Effect<void> =>
  Effect.gen(function*() {
    const state: ReadState = {
      line: '',
      stderr: '',
      exitCode: undefined,
      decoder: new TextDecoder(),
    }
    let event: ExecEvent | null = yield* nextEvent(context, handle)

    while (event !== null) {
      yield* applyEvent(context, state, event)
      event = yield* nextEvent(context, handle)
    }
    yield* finishRead(context, state)
  })

const respond = (context: PassContext, message: GuestResponse): Effect.Effect<void> =>
  Effect.gen(function*() {
    const text = encodeGuestResponse(message)

    if (Option.isNone(text)) {
      return yield* context.failPass(protocolError('The host response could not be encoded'))
    }
    yield* context.writePermit.withPermits(1)(
      Effect.tryPromise({
        try: () => context.process.sink.write(`${text.value}\n`),
        catch: () => 'the host response could not be written',
      }).pipe(Effect.catch((detail) => context.failPass(terminatedError(detail)))),
    )
  })

const admitCallCount = (context: PassContext): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    context.counter.calls += 1

    if (context.counter.calls <= context.request.limits.maxHostCalls) return true
    yield* context.failPass(hostCallLimit(context.request))
    return false
  })

const admitArgumentBytes = (context: PassContext, call: GuestCall): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    const bytes = Option.match(jsonText(call.argument), { onNone: () => 0, onSome: utf8ByteLength })

    if (bytes <= context.request.limits.maxHostCallArgumentBytes) return true
    yield* context.failPass(outputLimit('host-call-argument', context.request, bytes))
    return false
  })

const admitCall = (context: PassContext, call: GuestCall): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    const counted = yield* admitCallCount(context)

    if (!counted) return false
    return yield* admitArgumentBytes(context, call)
  })

const respondSuccess = (
  context: PassContext,
  call: GuestCall,
  value: Schema.Json,
): Effect.Effect<void> =>
  Effect.gen(function*() {
    const bytes = Option.match(jsonText(value), { onNone: () => 0, onSome: utf8ByteLength })

    if (bytes > context.request.limits.maxHostCallResultBytes) {
      return yield* context.failPass(outputLimit('host-call-result', context.request, bytes))
    }
    yield* respond(context, { t: 'response', id: call.id, ok: true, value })
  })

const settleHostOutcome = (
  context: PassContext,
  call: GuestCall,
  outcome: CodeHostCallResult,
): Effect.Effect<void> =>
  Match.value(outcome).pipe(
    Match.tag('CodeHostCallFailure', (failure) =>
      respond(context, { t: 'response', id: call.id, ok: false, error: failure.error })),
    Match.tag('CodeHostCallSuccess', (success) =>
      respondSuccess(context, call, success.value)),
    Match.exhaustive,
  )

const serveHostCall = (context: PassContext, call: GuestCall): Effect.Effect<void> =>
  Effect.gen(function*() {
    const admitted = yield* admitCall(context, call)

    if (!admitted) return
    yield* relayHostCall(context, call)
  })

const relayHostCall = (context: PassContext, call: GuestCall): Effect.Effect<void> =>
  Effect.gen(function*() {
    const outcome = yield* context.host.call(
      CodeHostCall.make({ namespace: call.namespace, method: call.method, argument: call.argument }),
    )
    const decoded = Schema.decodeOption(CodeHostCallResult)(outcome)

    if (Option.isNone(decoded)) {
      return yield* context.failPass(
        protocolError('The execution host returned a value outside the CodeHostCallResult schema'),
      )
    }
    yield* settleHostOutcome(context, call, decoded.value)
  })

const serveHostCalls = (context: PassContext): Effect.Effect<void> =>
  Effect.forever(Queue.take(context.hostCalls).pipe(Effect.flatMap((call) => serveHostCall(context, call))))

const resultLimit = (request: CodeExecutionRequest, observed: number): CodeOutputLimitError =>
  CodeOutputLimitError.make({
    implementation: microVmCodeExecutorImplementation,
    surface: 'result',
    limit: request.limits.maxResultBytes,
    observed,
    logs: [],
  })

const encodedResultBytes = (value: Schema.Json): Effect.Effect<number, CodeExecutionProtocolError> =>
  Option.match(jsonText(value), {
    onNone: () => Effect.fail(protocolError('The guest program value could not be re-encoded')),
    onSome: (text) => Effect.succeed(utf8ByteLength(text)),
  })

const withinResultLimit = (
  request: CodeExecutionRequest,
  bytes: number,
): Effect.Effect<number, CodeOutputLimitError> =>
  bytes <= request.limits.maxResultBytes
    ? Effect.succeed(bytes)
    : Effect.fail(resultLimit(request, bytes))

const measureResult = (
  request: CodeExecutionRequest,
  value: Schema.Json,
): Effect.Effect<number, CodeExecutionProtocolError | CodeOutputLimitError> =>
  Effect.gen(function*() {
    const bytes = yield* encodedResultBytes(value)
    return yield* withinResultLimit(request, bytes)
  })

const resourceUse = (
  startedAt: number,
  finishedAt: number,
  counter: PassCounter,
  logBytes: number,
  resultBytes: number,
): CodeExecutionResourceUse =>
  CodeExecutionResourceUse.make({
    wallTime: Duration.millis(Math.max(0, finishedAt - startedAt)),
    hostCalls: counter.calls,
    logBytes,
    resultBytes,
  })

const completePass = (
  context: PassContext,
  outcome: Extract<GuestOutcome, { readonly t: 'completed' }>,
  startedAt: number,
  finishedAt: number,
): Effect.Effect<CodeExecutionResult, CodeExecutionProtocolError | CodeOutputLimitError> =>
  Effect.gen(function*() {
    const resultBytes = yield* measureResult(context.request, outcome.value)

    return CodeExecutionResult.make({
      implementation: microVmCodeExecutorImplementation,
      value: outcome.value,
      logs: outcome.logs,
      resourceUse: resourceUse(
        startedAt,
        finishedAt,
        context.counter,
        outcome.logBytes,
        resultBytes,
      ),
    })
  })

const settleOutcome = (
  context: PassContext,
  outcome: GuestOutcome,
  startedAt: number,
  finishedAt: number,
): Effect.Effect<CodeExecutionResult, CodeExecutionError> =>
  Match.value(outcome).pipe(
    Match.discriminator('t')('completed', (completed) => completePass(context, completed, startedAt, finishedAt)),
    Match.discriminator('t')('failed', (failed) =>
      Effect.fail(
        CodeProgramFailedError.make({
          implementation: microVmCodeExecutorImplementation,
          reason: failed.reason,
          thrown: failed.thrown,
          message: boundedMessage(failed.message),
          logs: failed.logs,
        }),
      )),
    Match.discriminator('t')('source-invalid', (invalid) =>
      Effect.fail(
        CodeSourceError.make({
          implementation: microVmCodeExecutorImplementation,
          reason: 'invalid',
          message: boundedMessage(invalid.message),
        }),
      )),
    Match.discriminator('t')('source-not-a-function', (notAFunction) =>
      Effect.fail(
        CodeSourceError.make({
          implementation: microVmCodeExecutorImplementation,
          reason: 'not-a-function',
          message: boundedMessage(
            `The source expression evaluated to ${notAFunction.actual}; it must evaluate to one async function`,
          ),
        }),
      )),
    Match.discriminator('t')('log-limit', (limit) =>
      Effect.fail(
        CodeOutputLimitError.make({
          implementation: microVmCodeExecutorImplementation,
          surface: 'logs',
          limit: context.request.limits.maxLogBytes,
          observed: limit.observed,
          logs: limit.logs,
        }),
      )),
    Match.discriminator('t')('result-limit', (limit) =>
      Effect.fail(
        CodeOutputLimitError.make({
          implementation: microVmCodeExecutorImplementation,
          surface: 'result',
          limit: context.request.limits.maxResultBytes,
          observed: limit.observed,
          logs: limit.logs,
        }),
      )),
    Match.exhaustive,
  )

const makePassContext = (
  request: CodeExecutionRequest,
  host: CodeExecutionHost['Service'],
  process: GuestProcess,
): Effect.Effect<PassContext> =>
  Effect.gen(function*() {
    const ready = yield* Deferred.make<void, CodeExecutionError>()
    const terminal = yield* Deferred.make<GuestOutcome, CodeExecutionError>()

    return {
      request,
      host,
      process,
      ready,
      terminal,
      hostCalls: yield* Queue.unbounded<GuestCall>(),
      writePermit: yield* Semaphore.make(1),
      counter: { calls: 0 },
      failPass: makeFailPass(ready, terminal),
    }
  })

const awaitReady = (ready: Deferred.Deferred<void, CodeExecutionError>): Effect.Effect<void, CodeExecutionError> =>
  Deferred.await(ready).pipe(
    Effect.timeoutOrElse({
      duration: GUEST_READY_TIMEOUT,
      orElse: () => startError('The guest harness did not report ready'),
    }),
  )

const awaitOutcome = (
  request: CodeExecutionRequest,
  terminal: Deferred.Deferred<GuestOutcome, CodeExecutionError>,
): Effect.Effect<GuestOutcome, CodeExecutionError> =>
  Deferred.await(terminal).pipe(
    Effect.timeoutOrElse({
      duration: request.limits.maxWallTime,
      orElse: () =>
        CodeExecutionTimeoutError.make({
          implementation: microVmCodeExecutorImplementation,
          kind: 'wall-clock',
          maxWallTime: request.limits.maxWallTime,
          logs: [],
        }),
    }),
  )

const runGuestPass = (
  request: CodeExecutionRequest,
  host: CodeExecutionHost['Service'],
  process: GuestProcess,
): Effect.Effect<CodeExecutionResult, CodeExecutionError, Scope.Scope> =>
  Effect.gen(function*() {
    const context = yield* makePassContext(request, host, process)
    const concurrency = request.limits.maxHostCallConcurrency ?? 4

    yield* readEvents(context, process.handle).pipe(Effect.forkScoped)
    yield* Effect.forEach(
      Array.from({ length: concurrency }, () => serveHostCalls(context)),
      (server) => server,
      { concurrency, discard: true },
    ).pipe(Effect.forkScoped)

    yield* awaitReady(context.ready)
    const startedAt = yield* Clock.currentTimeMillis
    const outcome = yield* awaitOutcome(request, context.terminal)
    const finishedAt = yield* Clock.currentTimeMillis

    return yield* settleOutcome(context, outcome, startedAt, finishedAt)
  })

const makeExecute = (options: MicroVmCodeExecutorOptions): CodeExecutorExecute =>
  Effect.fnUntraced(function*(
    request,
  ): Effect.fn.Return<
    CodeExecutionResult,
    CodeExecutionError,
    Scope.Scope | CodeExecutionHost
  > {
    yield* validateRequest(request)

    const host = yield* CodeExecutionHost
    const entropy = yield* Random.nextInt
    const second = yield* Random.nextInt
    const sandbox = yield* Effect.acquireRelease(
      launchSandbox(guestConfigOf(request), setupOf(options), nextSandboxName(entropy, second)),
      stopSandbox,
    )
    yield* provisionSandbox(sandbox)
    const process = yield* openGuestProcess(sandbox)

    return yield* runGuestPass(request, host, process)
  })

export const microVmCodeExecutorLayer = (
  options: MicroVmCodeExecutorOptions = {},
): Layer.Layer<CodeExecutor> => Layer.succeed(CodeExecutor)(CodeExecutor.of({ execute: makeExecute(options) }))

export const NodeCodeExecutor = {
  layer: microVmCodeExecutorLayer,
  implementation: microVmCodeExecutorImplementation,
} as const
