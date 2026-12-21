import * as Schema from 'effect/Schema'

/** @internal */
export const GuestLogs = Schema.Array(Schema.String).check(Schema.isMaxLength(4_096))

/** @internal */
export const GuestCall = Schema.Struct({
  t: Schema.Literal('call'),
  id: Schema.Natural,
  namespace: Schema.String,
  method: Schema.String,
  argument: Schema.Json,
})

/** @internal */
export const GuestReady = Schema.Struct({ t: Schema.Literal('ready') })

/** @internal */
export const GuestOutcome = Schema.Union([
  Schema.Struct({
    t: Schema.Literal('completed'),
    value: Schema.Json,
    logs: GuestLogs,
    logBytes: Schema.Natural,
    resultBytes: Schema.Natural,
  }),
  Schema.Struct({
    t: Schema.Literal('failed'),
    reason: Schema.Literals(['threw', 'rejected', 'non-json-result']),
    thrown: Schema.Json,
    message: Schema.String,
    logs: GuestLogs,
  }),
  Schema.Struct({ t: Schema.Literal('source-invalid'), message: Schema.String, logs: GuestLogs }),
  Schema.Struct({ t: Schema.Literal('source-not-a-function'), actual: Schema.String, logs: GuestLogs }),
  Schema.Struct({ t: Schema.Literal('log-limit'), observed: Schema.Natural, logs: GuestLogs }),
  Schema.Struct({ t: Schema.Literal('result-limit'), observed: Schema.Natural, logs: GuestLogs }),
])

/** @internal */
export const GuestMessage = Schema.Union([GuestCall, GuestReady, GuestOutcome])

/** @internal */
export const GuestResponse = Schema.Struct({
  t: Schema.Literal('response'),
  id: Schema.Natural,
  ok: Schema.Boolean,
  value: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Json),
})

/** @internal */
export const GuestConfig = Schema.Struct({
  source: Schema.String,
  namespaces: Schema.Array(
    Schema.Struct({ name: Schema.String, methods: Schema.Array(Schema.String) }),
  ),
  limits: Schema.Struct({
    maxLogBytes: Schema.Natural,
    maxResultBytes: Schema.Natural,
    maxHostCallArgumentBytes: Schema.Natural,
  }),
})

/** @internal */
export type GuestCall = typeof GuestCall.Type
/** @internal */
export type GuestOutcome = typeof GuestOutcome.Type
/** @internal */
export type GuestResponse = typeof GuestResponse.Type
/** @internal */
export type GuestConfig = typeof GuestConfig.Type
