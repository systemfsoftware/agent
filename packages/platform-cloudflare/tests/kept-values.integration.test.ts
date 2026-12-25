import * as R2KeptValues from '@systemfsoftware/agent-platform-cloudflare/r2-kept-values'
import * as R2ToolResultStorage from '@systemfsoftware/agent-platform-cloudflare/r2-tool-result-storage'
import { RunId, ThreadId } from '@systemfsoftware/agent/identifiers'
import { type KeptValue, KeptValueStore, MAX_KEPT_VALUE_BYTES } from '@systemfsoftware/agent/kept-values'
import { ToolResultStorage } from '@systemfsoftware/agent/tool-result-storage'
import { Gherkin, Given, it, makeFeature, Then, When } from '@systemfsoftware/effect-gherkin-spec'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'

const threadId = ThreadId.make('person/one')
const rows: KeptValue = { threadId, runId: RunId.make('run-1'), name: 'rows' }

/** A real R2 bucket of the local Workers runtime. */
const stores = Layer.unwrap(
  Effect.gen(function*() {
    const runtime = yield* Effect.acquireRelease(
      Effect.sync(() =>
        new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default {}', r2Buckets: ['KEPT'] }))
      ),
      (running) => Effect.promise(() => running.dispose()),
    )
    const bucket = yield* Effect.promise(() => runtime.getR2Bucket('KEPT'))

    return Layer.merge(R2KeptValues.layer({ bucket, threadId }), R2ToolResultStorage.layer(bucket, threadId))
  }),
)

const refusal = Effect.fnUntraced(function*(value: KeptValue) {
  const store = yield* KeptValueStore

  return (yield* Effect.flip(store.get(value))).reason
})

const Feature = makeFeature({ it })

Feature('A program keeps values for later programs of its Run')
  .live('each scenario writes to a bucket of the local Workers runtime')
  .withScenarioLayer(stores)
  .body(({ scenario }) => {
    scenario(
      'The newest value of a name is read back, by its own Run and Thread only',
      Gherkin.Do.pipe(
        Given('a name that was kept twice')('kept', () =>
          Effect.gen(function*() {
            const store = yield* KeptValueStore

            yield* store.put(rows, '[1]')
            yield* store.put(rows, '[2]')
          })),
        When('its Run, another Run and another Thread read it')('read', () =>
          Effect.gen(function*() {
            const store = yield* KeptValueStore

            return {
              own: yield* store.get(rows),
              otherRun: yield* refusal({ ...rows, runId: RunId.make('run-2') }),
              otherThread: yield* refusal({ ...rows, threadId: ThreadId.make('person/two') }),
            }
          })),
        Then('only its Run gets the second value')(({ read }, expect) =>
          expect(read).toEqual({ own: '[2]', otherRun: 'not-found', otherThread: 'not-found' })
        ),
      ),
    )

    scenario(
      'A Tool result that was too long to show is read whole',
      Gherkin.Do.pipe(
        Given('a result the engine saved')('id', () =>
          Effect.gen(function*() {
            const storage = yield* Effect.fromOption(Option.fromUndefinedOr(yield* ToolResultStorage))

            return yield* storage.save({ threadId, text: '{"rows":[4,5]}' })
          })),
        When('a program reads it by its id')('text', ({ id }) =>
          Effect.gen(function*() {
            const store = yield* KeptValueStore

            return yield* store.result({ threadId, id })
          })),
        Then('it gets the whole text')(({ text }, expect) => expect(text).toBe('{"rows":[4,5]}')),
      ),
    )

    scenario(
      'An object above the size limit is refused',
      Gherkin.Do.pipe(
        Given('a value one byte over the limit')('kept', () =>
          Effect.gen(function*() {
            const store = yield* KeptValueStore

            yield* store.put(rows, 'x'.repeat(MAX_KEPT_VALUE_BYTES + 1))
          })),
        When('its Run reads it')('reason', () => refusal(rows)),
        Then('the read is refused as too large')(({ reason }, expect) => expect(reason).toBe('too-large')),
      ),
    )
  })
