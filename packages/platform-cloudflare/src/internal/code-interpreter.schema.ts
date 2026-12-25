import * as Schema from 'effect/Schema'

const LogLine = Schema.String.check(Schema.isMaxLength(16 * 1024))
const BoundedLogs = Schema.Array(LogLine).check(Schema.isMaxLength(4_096))

/** @internal */
export const InterpreterProgress = Schema.Struct({
  logs: BoundedLogs,
  logBytes: Schema.Natural,
  hostCalls: Schema.Natural,
  interruptPolls: Schema.Natural,
})

const InterpreterLimits = Schema.Struct({
  maxLogBytes: Schema.Natural,
  maxResultBytes: Schema.Natural,
  maxHostCalls: Schema.Natural,
  maxHostCallArgumentBytes: Schema.Natural,
  maxInterruptPolls: Schema.Natural,
  memoryBytes: Schema.Natural,
})

const StartStep = Schema.TaggedStruct('start', {
  expression: Schema.String,
  namespaces: Schema.Array(
    Schema.Struct({ name: Schema.NonEmptyString, methods: Schema.Array(Schema.NonEmptyString) }),
  ),
  limits: InterpreterLimits,
})

const SettledCall = Schema.Struct({
  id: Schema.Natural,
  succeeded: Schema.Boolean,
  payload: Schema.String,
})

const ResumeStep = Schema.TaggedStruct('resume', {
  image: Schema.Uint8Array,
  progress: InterpreterProgress,
  settled: Schema.Array(SettledCall),
  limits: InterpreterLimits,
})

const InterpreterStep = Schema.Union([StartStep, ResumeStep])

const PendingCall = Schema.Struct({
  id: Schema.Natural,
  namespace: Schema.String,
  method: Schema.String,
  argument: Schema.String,
})
/** @internal */
export const InterpreterOutcome = Schema.Union([
  Schema.TaggedStruct('waiting', {
    image: Schema.Uint8Array,
    calls: Schema.Array(PendingCall),
    progress: InterpreterProgress,
  }),
  Schema.TaggedStruct('completed', { text: Schema.String, progress: InterpreterProgress }),
  Schema.TaggedStruct('source-invalid', { message: Schema.String }),
  Schema.TaggedStruct('source-not-a-function', { actual: Schema.String }),
  Schema.TaggedStruct('program-failed', {
    reason: Schema.Literals(['threw', 'rejected', 'non-json-result']),
    thrown: Schema.Json,
    message: Schema.String,
    progress: InterpreterProgress,
  }),
  Schema.TaggedStruct('log-limit', { observed: Schema.Natural, progress: InterpreterProgress }),
  Schema.TaggedStruct('argument-limit', { observed: Schema.Natural, progress: InterpreterProgress }),
  Schema.TaggedStruct('host-call-limit', { progress: InterpreterProgress }),
  Schema.TaggedStruct('cpu-limit', { progress: InterpreterProgress }),
])
/** @internal */
export type InterpreterOutcome = typeof InterpreterOutcome.Type
/** @internal */
export type InterpreterProgress = typeof InterpreterProgress.Type
/** @internal */
export type InterpreterLimits = typeof InterpreterLimits.Type
/** @internal */
export type InterpreterStep = typeof InterpreterStep.Type
/** @internal */
export type PendingCall = typeof PendingCall.Type
/** @internal */
export type SettledCall = typeof SettledCall.Type
