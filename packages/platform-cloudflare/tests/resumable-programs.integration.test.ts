import { CodeModeFailure, CodeModeSuccess } from '@systemfsoftware/agent/code-mode'
import { Gherkin, Given, it, makeFeature, Then, When } from '@systemfsoftware/effect-gherkin-spec'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'

import { type Pass, Report, ScenarioText } from './__fixtures__/resumable-program.schema'

const worker = new URL('./__fixtures__/resumable-program.worker.ts', import.meta.url).pathname

/** A real workerd Durable Object that is stopped with `ctx.abort()` while a call runs, then opened again. */
class Workerd extends Context.Service<Workerd, Miniflare>()('test/Workerd') {}

const workerd = Layer.effect(
  Workerd,
  Effect.gen(function*() {
    const { outputFiles } = yield* Effect.promise(() =>
      build({
        entryPoints: [worker],
        bundle: true,
        write: false,
        format: 'esm',
        target: 'es2022',
        platform: 'browser',
        conditions: ['@systemfsoftware/source', 'workerd', 'worker', 'browser'],
        external: ['cloudflare:*', 'node:*'],
        logLevel: 'silent',
      })
    )

    return yield* Effect.acquireRelease(
      Effect.sync(() =>
        new Miniflare(convertV4MiniflareOptions({
          modules: true,
          script: outputFiles.map(({ text }) => text).join(''),
          modulesRoot: '/',
          compatibilityDate: '2025-05-01',
          compatibilityFlags: ['nodejs_compat', 'enable_ctx_exports', 'no_handle_cross_request_promise_resolution'],
          workerLoaders: { LOADER: {} },
          durableObjects: { PROGRAMS: { className: 'ResumableProgramObject', useSQLite: true } },
        }))
      ),
      (running) => Effect.promise(() => running.dispose()),
    )
  }),
)

const ran = Effect.fnUntraced(function*(name: string, passes: ReadonlyArray<Pass>, upgrade: boolean) {
  const runtime = yield* Workerd
  const body = yield* Schema.encodeEffect(ScenarioText)({ name, passes, upgrade })
  const response = yield* Effect.promise(() => runtime.dispatchFetch('http://placeholder/', { method: 'POST', body }))

  const report = yield* Schema.decodeUnknownEffect(Report)(yield* Effect.promise(() => response.json()))
  const results = yield* Effect.forEach(
    report.results,
    Effect.fnUntraced(function*(result) {
      if (result === 'stopped') return result
      const answer = yield* Schema.decodeUnknownEffect(Schema.Union([CodeModeSuccess, CodeModeFailure]))(result.answer)

      return { ...result, answer }
    }),
  )

  return { ...report, results }
})

const code = `async () => {
  const stamp = Math.random();
  globalThis.kept = Array.from({ length: 5000 }, (_, id) => ({ id, stamp }));
  const reads = await Promise.all([ledger.read({ label: 'a' }), ledger.read({ label: 'b' })]);
  await ledger.put({ label: 'first' });
  let paid;
  try { paid = await ledger.pay({ label: 'pay' }) } catch (refused) { paid = refused._tag }
  await ledger.put({ label: 'second' });
  return { reads, paid, rows: kept.filter((row) => row.stamp === stamp).length };
}`

const closing = `async () => { await ledger.pay({ label: 'pay' }); await ledger.close({ label: 'close' }); }`
const short = `async () => ledger.read({ label: 'a' })`

const finished = (paid: string) => ({
  answer: { result: { reads: ['a done', 'b done'], paid, rows: 5000 }, logs: [] },
  changed: ['first', 'second'],
})

const stoppedAt = (stopAt: string): ReadonlyArray<Pass> => [{ code, run: 'one', stopAt }, { code, run: 'one' }]

const Feature = makeFeature({ it })

Feature('A program continues after its host stops')
  .live('each scenario stops a Durable Object of the local Workers runtime')
  .withScenarioLayer(workerd)
  .body(({ scenario }) => {
    scenario(
      'A program continues where it waited',
      Gherkin.Do.pipe(
        Given('a program whose host stops in its last write')('passes', () => Effect.succeed(stoppedAt('second'))),
        When('the Run is tried again')(
          'report',
          ({ passes }) => ran('A program continues where it waited', passes, false),
        ),
        Then('it has its memory, its finished calls and the state of its host')(({ report }, expect) =>
          expect(report).toMatchObject({
            results: ['stopped', finished('pay done')],
            starts: { a: 1, b: 1, first: 1, pay: 1, second: 2 },
          })
        ),
      ),
    )

    scenario(
      'A read that was cut off runs again',
      Gherkin.Do.pipe(
        Given('a program whose host stops in one of two parallel reads')(
          'passes',
          () => Effect.succeed(stoppedAt('b')),
        ),
        When('the Run is tried again')(
          'report',
          ({ passes }) => ran('A read that was cut off runs again', passes, false),
        ),
        Then('only the read ran twice')(({ report }, expect) =>
          expect(report).toMatchObject({
            results: ['stopped', finished('pay done')],
            starts: { b: 2, first: 1, pay: 1, second: 1 },
          })
        ),
      ),
    )

    scenario(
      'An unsafe write never starts twice',
      Gherkin.Do.pipe(
        Given('a program whose host stops in a payment')('passes', () => Effect.succeed(stoppedAt('pay'))),
        When('the Run is tried again')(
          'report',
          ({ passes }) => ran('An unsafe write never starts twice', passes, false),
        ),
        Then('the payment started once and the program was told')(({ report }, expect) =>
          expect(report).toMatchObject({
            results: ['stopped', finished('CallOutcomeUncertain')],
            starts: { a: 1, b: 1, first: 1, pay: 1, second: 1 },
          })
        ),
      ),
    )

    scenario(
      'A finished program answers again without running',
      Gherkin.Do.pipe(
        Given('a program that finished before its answer was recorded by the Run')(
          'passes',
          () => Effect.succeed([{ code, run: 'one' }, { code, run: 'one' }]),
        ),
        When('the Run is tried again')(
          'report',
          ({ passes }) => ran('A finished program answers again without running', passes, false),
        ),
        Then('the answer is the same, nothing started again, and only the answer is kept')(({ report }, expect) =>
          expect(report).toMatchObject({
            results: [finished('pay done'), { answer: finished('pay done').answer }],
            starts: { a: 1, b: 1, first: 1, pay: 1, second: 1 },
            recorded: { programs: 1, parts: 0 },
          })
        ),
      ),
    )

    scenario(
      'A program that was cut off while it ended still ends',
      Gherkin.Do.pipe(
        Given('a program whose host stops in the call that ends it')(
          'passes',
          () => Effect.succeed([{ code: closing, run: 'one', stopAt: 'close' }, { code: closing, run: 'one' }]),
        ),
        When('the Run is tried again')(
          'report',
          ({ passes }) => ran('A program that was cut off while it ended still ends', passes, false),
        ),
        Then('the ending call runs again and ends the program')(({ report }, expect) =>
          expect(report).toMatchObject({
            results: ['stopped', { answer: { result: 'close done', endedBy: 'ledger.close' } }],
            starts: { close: 2, pay: 1 },
          })
        ),
      ),
    )

    scenario(
      'A program of another engine build fails at once',
      Gherkin.Do.pipe(
        Given('a stopped program that another engine build recorded')(
          'passes',
          () => Effect.succeed(stoppedAt('second')),
        ),
        When('the Run is tried again')(
          'report',
          ({ passes }) => ran('A program of another engine build fails at once', passes, true),
        ),
        Then('it fails by name and starts nothing')(({ report }, expect) =>
          expect(report).toMatchObject({
            results: ['stopped', { answer: { _tag: 'CodeModeFailure', errorTag: 'CodeEngineUpgradedError' } }],
            starts: { a: 1, b: 1, first: 1, pay: 1, second: 1 },
          })
        ),
      ),
    )

    scenario(
      'A new Run removes the programs of earlier Runs',
      Gherkin.Do.pipe(
        Given('two Runs of one Thread')(
          'passes',
          () => Effect.succeed([{ code: short, run: 'one' }, { code: short, run: 'two' }]),
        ),
        When('the second Run starts its program')(
          'report',
          ({ passes }) => ran('A new Run removes the programs of earlier Runs', passes, false),
        ),
        Then('only its own program is kept')(({ report }, expect) =>
          expect(report).toMatchObject({ starts: { a: 2 }, recorded: { programs: 1, parts: 0 } })
        ),
      ),
    )
  })
