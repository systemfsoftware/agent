import * as Tool from 'effect/ai/Tool'
import * as Toolkit from 'effect/ai/Toolkit'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

import type { RunId, ThreadId } from '../core/Identifiers'
import { utf8ByteLength } from '../core/internal/utf8'
import { ToolResultId } from '../core/ToolResultStorage'
import { ContextWindow } from '../engine/ContextWindow'
import { ToolExecutionClass } from '../engine/DurableStep'
import { KeptName, KeptText, KeptValueError } from './KeptValues.schema'

export { KeptName, KeptValueError } from './KeptValues.schema'

export const MAX_KEPT_VALUE_BYTES = 8 * 1024 * 1024

/** Where one Run keeps one value. */
export interface KeptValue {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly name: KeptName
}

/** A Tool result of the Thread that was too long to show, saved by `ToolResultStorage`. */
export interface KeptResult {
  readonly threadId: ThreadId
  readonly id: ToolResultId
}

/**
 * Host-owned storage for the JSON text a Run keeps between its programs. `put` replaces an earlier
 * value of the same name and must finish before it returns, so a value survives a crash. Every
 * operation must enforce Thread isolation. Hosts own retention, quotas and cleanup.
 */
export class KeptValueStore extends Context.Service<KeptValueStore, {
  readonly put: (value: KeptValue, text: string) => Effect.Effect<void, KeptValueError>
  readonly get: (value: KeptValue) => Effect.Effect<string, KeptValueError>
  readonly result: (result: KeptResult) => Effect.Effect<string, KeptValueError>
}>()('@effect-agent/capabilities/KeptValueStore') {}

export const Put = Tool.make('keep_put', {
  description:
    'Keep a JSON value under a name for later programs of this task. The same name replaces the earlier value. Keep what a later program needs instead of returning or logging it.',
  parameters: Schema.Struct({ name: KeptName, value: Schema.Json }),
  success: Schema.Struct({ name: KeptName, bytes: Schema.Natural }),
  failure: KeptValueError,
  failureMode: 'return',
})
  .annotate(ToolExecutionClass, 'idempotent')

export const Get = Tool.make('keep_get', {
  description:
    'Read a value an earlier program kept, by its name. A fullResultId from a truncated result works as a name too, and answers the whole result.',
  parameters: Schema.Struct({ name: Schema.Union([KeptName, ToolResultId]) }),
  success: Schema.Json,
  failure: KeptValueError,
  failureMode: 'return',
})
  .annotate(ToolExecutionClass, 'readonly')
  .annotate(Tool.Readonly, true)

/** The two methods to list as a Code Mode namespace: `tools: { ...yours, keep: KeptValues.methods }`. */
export const methods = { put: Put, get: Get } as const

export const toolkit = Toolkit.make(Put, Get)

const currentRun = Effect.flatMap(
  Effect.serviceOption(ContextWindow),
  Option.match({
    onNone: () =>
      Effect.fail(KeptValueError.make({ reason: 'unavailable', message: 'Values are kept only while a task runs.' })),
    onSome: (window) => window.status,
  }),
)

const isResultId = Schema.is(ToolResultId)

const invalid = (name: string) => () =>
  KeptValueError.make({ reason: 'invalid-value', message: `${name} does not hold readable JSON.` })

export const layer = toolkit.toLayer(
  Effect.map(KeptValueStore, (store) => ({
    keep_put: Effect.fnUntraced(function*({ name, value }) {
      const { threadId, runId } = yield* currentRun
      const text = yield* Schema.encodeEffect(KeptText)(value).pipe(Effect.mapError(invalid(name)))
      const bytes = utf8ByteLength(text)

      if (bytes > MAX_KEPT_VALUE_BYTES) {
        return yield* KeptValueError.make({
          reason: 'too-large',
          message: `${name} has ${bytes} bytes; one value may have ${MAX_KEPT_VALUE_BYTES}.`,
        })
      }
      yield* store.put({ threadId, runId, name }, text)

      return { name, bytes }
    }),
    keep_get: Effect.fnUntraced(function*({ name }) {
      const { threadId, runId } = yield* currentRun
      const text =
        yield* (isResultId(name) ? store.result({ threadId, id: name }) : store.get({ threadId, runId, name }))

      return yield* Schema.decodeEffect(KeptText)(text).pipe(Effect.mapError(invalid(name)))
    }),
  })),
)
