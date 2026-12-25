import type { ThreadId } from '@systemfsoftware/agent/identifiers'
import {
  type KeptResult,
  type KeptValue,
  KeptValueError,
  KeptValueStore,
  MAX_KEPT_VALUE_BYTES,
} from '@systemfsoftware/agent/kept-values'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'

import { toolResultKey } from './internal/tool-result-key'

/** The object surface read here, independent of Worker/DOM type differences. */
export interface R2KeptObject {
  readonly size: number
  readonly text: () => Promise<string>
  readonly body: { readonly cancel: () => Promise<void> }
}

/** Native R2 surface used here. */
export interface R2KeptValueBucket {
  readonly put: (
    key: string,
    value: string,
    options: { readonly httpMetadata: { readonly contentType: string } },
  ) => Promise<object | null>
  readonly get: (key: string) => Promise<R2KeptObject | null>
}

const unavailable = () =>
  KeptValueError.make({ reason: 'unavailable', message: 'Kept values are temporarily unavailable.' })

const missing = () => KeptValueError.make({ reason: 'not-found', message: 'Nothing is kept under that name here.' })

const tooLarge = () =>
  KeptValueError.make({ reason: 'too-large', message: `One kept value may have ${MAX_KEPT_VALUE_BYTES} bytes.` })

const valueKey = ({ threadId, runId, name }: KeptValue) =>
  `kept-values/${encodeURIComponent(threadId)}/${encodeURIComponent(runId)}/${name}.json`

const readText = (object: R2KeptObject): Effect.Effect<string, KeptValueError> =>
  object.size > MAX_KEPT_VALUE_BYTES
    ? Effect.tryPromise({ try: () => object.body.cancel(), catch: unavailable }).pipe(
      Effect.ignore,
      Effect.andThen(Effect.fail(tooLarge())),
    )
    : Effect.tryPromise({ try: () => object.text(), catch: unavailable })

/**
 * Values a Run keeps, as private objects under `kept-values/` scoped to one host-authorized Thread.
 * With the bucket of `R2ToolResultStorage`, a program can also read the whole of a truncated result.
 * The bucket owner controls retention and cleanup.
 */
export const layer = (options: {
  readonly bucket: R2KeptValueBucket
  readonly threadId: ThreadId
}): Layer.Layer<KeptValueStore> => {
  const { bucket, threadId } = options

  const own = <Location extends { readonly threadId: ThreadId }>(location: Location) =>
    location.threadId === threadId ? Effect.succeed(location) : Effect.fail(missing())

  const read = (key: string) =>
    Effect.tryPromise({ try: () => bucket.get(key), catch: unavailable }).pipe(
      Effect.flatMap((object) => object === null ? Effect.fail(missing()) : readText(object)),
    )

  return Layer.succeed(KeptValueStore, {
    put: (value: KeptValue, text: string) =>
      own(value).pipe(
        Effect.andThen(Effect.tryPromise({
          try: () =>
            bucket.put(valueKey(value), text, { httpMetadata: { contentType: 'application/json; charset=utf-8' } }),
          catch: unavailable,
        })),
        Effect.asVoid,
      ),
    get: (value: KeptValue) => own(value).pipe(Effect.andThen(read(valueKey(value)))),
    result: (result: KeptResult) => own(result).pipe(Effect.andThen(read(toolResultKey(result)))),
  })
}
