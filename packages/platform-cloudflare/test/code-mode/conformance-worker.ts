import { codeExecutorConformanceCases } from '@systemfsoftware/agent-testing/code-executor-conformance'
import {
  type CodeExecutionError,
  CodeExecutionHost,
  CodeExecutionLimits,
  CodeExecutionNamespace,
  CodeExecutionRequest,
  CodeExecutor,
  CodeHostCallFailure,
  CodeHostCallSuccess,
} from '@systemfsoftware/agent/code-executor'
import { NetworkDisabled } from '@systemfsoftware/agent/sandbox'
import { DurableObject } from 'cloudflare:workers'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import type * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Predicate from 'effect/Predicate'

import { dynamicWorkerCodeExecutorLayer, dynamicWorkerImplementation } from '../../src/CloudflareCodeMode'

interface CountedLoader extends WorkerLoader {
  readonly ids: Array<string>
}

const countLoads = (loader: WorkerLoader): CountedLoader => {
  const ids: Array<string> = []

  return {
    ids,
    get: (id, getCode) =>
      loader.get(id, () => {
        ids.push(String(id))

        return getCode()
      }),
    load: () => {
      throw new Error('a program loaded a Worker of its own')
    },
  }
}

interface WorkerEnv {
  readonly LOADER: WorkerLoader
  readonly CODE_MODE_EXECUTORS: DurableObjectNamespace<CodeModeExecutorObject>
}

const executorLayerFor = (env: WorkerEnv): Layer.Layer<CodeExecutor> =>
  dynamicWorkerCodeExecutorLayer({ loader: env.LOADER, owner: 'conformance' })

const baseLimits = CodeExecutionLimits.make({
  maxSourceBytes: 64 * 1024,
  maxWallTime: Duration.seconds(15),
  maxLogBytes: 16 * 1024,
  maxResultBytes: 64 * 1024,
  maxHostCalls: 8,
  maxHostCallArgumentBytes: 16 * 1024,
  maxHostCallResultBytes: 32 * 1024,
})

const request = (
  source: string,
  overrides?: {
    readonly limits?: CodeExecutionLimits
    readonly namespaces?: ReadonlyArray<CodeExecutionNamespace>
    readonly network?: CodeExecutionRequest['network']
  },
): CodeExecutionRequest =>
  CodeExecutionRequest.make({
    language: 'javascript',
    source,
    namespaces: overrides?.namespaces ?? [],
    network: overrides?.network ?? NetworkDisabled.make({}),
    limits: overrides?.limits ?? baseLimits,
  })

const unusedHost: CodeExecutionHost['Service'] = {
  call: () => Effect.die(new Error('no host call expected')),
}

const executeOutcome = (
  req: CodeExecutionRequest,
  host: CodeExecutionHost['Service'] = unusedHost,
): Effect.Effect<{ readonly tag: string; readonly detail: unknown }, never, CodeExecutor> =>
  Effect.gen(function*() {
    const executor = yield* CodeExecutor

    return yield* executor
      .execute(req)
      .pipe(Effect.provideService(CodeExecutionHost, CodeExecutionHost.of(host)))
  }).pipe(
    Effect.scoped,
    Effect.map((result) => ({
      tag: 'success',
      detail: { value: result.value, logs: result.logs, implementation: result.implementation },
    })),
    Effect.catch((error: CodeExecutionError) => Effect.succeed({ tag: error._tag, detail: error })),
  )

const runOutcome = (
  req: CodeExecutionRequest,
  layer: Layer.Layer<CodeExecutor>,
  host: CodeExecutionHost['Service'] = unusedHost,
): Effect.Effect<{ readonly tag: string; readonly detail: unknown }> =>
  executeOutcome(req, host).pipe(Effect.provide(layer))

interface ProgramCase {
  readonly label: string
  readonly source: string
  readonly callsHost: boolean
}

const programCases: ReadonlyArray<ProgramCase> = [
  { label: 'function-expression', source: `async () => ({ shape: 'function' })`, callsHost: false },
  {
    label: 'trailing-semicolon',
    source: `async () => ({ shape: 'semicolon' });`,
    callsHost: false,
  },
  {
    label: 'markdown-fence',
    source: '```js\nasync () => ({ shape: "fence" });\n```',
    callsHost: false,
  },
  {
    label: 'top-level-await',
    source: `const doubled = await Promise.resolve(21);\ndoubled * 2`,
    callsHost: false,
  },
  { label: 'iife', source: `(async () => ({ shape: 'iife' }))()`, callsHost: false },
  {
    label: 'export-default-function',
    source: `export default async () => ({ shape: 'export' })`,
    callsHost: false,
  },
  { label: 'export-default-value', source: `export default 7;`, callsHost: false },
  {
    label: 'export-default-declaration',
    source: `export default async function () { return { shape: 'declaration' }; }`,
    callsHost: false,
  },
  {
    label: 'function-declaration-called',
    source: `async function main() { return { shape: 'called' }; }\nmain()`,
    callsHost: false,
  },
  {
    label: 'typescript-annotations',
    source: `const parts: string[] = await Promise.resolve(['a', 'b']);\nparts.join('-')`,
    callsHost: false,
  },
  {
    label: 'typescript-arrow',
    source: `async (): Promise<{ shape: 'ts' }> => ({ shape: 'ts' })`,
    callsHost: false,
  },
  {
    label: 'typescript-fence',
    source: "```ts\nconst parts: string[] = await Promise.resolve(['a', 'b']);\nparts.join('-')\n```",
    callsHost: false,
  },
  {
    label: 'statement-list-with-tool',
    source: `const first = await warehouse.query({ sql: 'select 1' });\n({ first })`,
    callsHost: true,
  },
  { label: 'invalid-syntax', source: `async () => {`, callsHost: false },
]

interface ProgramOutcome {
  readonly label: string
  readonly tag: string
  readonly value: unknown
  readonly reason: unknown
  readonly message: unknown
}

const outcomeField = (detail: unknown, field: string): unknown =>
  Predicate.isObject(detail) && field in detail ? detail[field] : null

const runProgramCorpus = (env: WorkerEnv): Effect.Effect<ReadonlyArray<ProgramOutcome>> =>
  Effect.gen(function*() {
    const layer = executorLayerFor(env)
    const namespace = CodeExecutionNamespace.make({ name: 'warehouse', methods: ['query'] })
    const host: CodeExecutionHost['Service'] = {
      call: () => Effect.succeed(CodeHostCallSuccess.make({ value: 'ledger' })),
    }
    const outcomes: Array<ProgramOutcome> = []

    for (const programCase of programCases) {
      const outcome = yield* runOutcome(
        request(programCase.source, {
          namespaces: programCase.callsHost ? [namespace] : [],
        }),
        layer,
        programCase.callsHost ? host : unusedHost,
      )

      outcomes.push({
        label: programCase.label,
        tag: outcome.tag,
        value: outcomeField(outcome.detail, 'value'),
        reason: outcomeField(outcome.detail, 'reason'),
        message: outcomeField(outcome.detail, 'message'),
      })
    }

    return outcomes
  })

const runAllChecks = (env: WorkerEnv): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function*() {
    const layer = executorLayerFor(env)
    const failures: Array<string> = []

    // Isolated-only enforcement (testing spec §8.1): the deterministic
    // substitute cannot prove these, but a real Dynamic Worker must.
    const networkOutcome = yield* runOutcome(
      request(`async () => { const r = await fetch("https://example.com"); return r.status; }`),
      layer,
    )

    if (networkOutcome.tag !== 'CodeProgramFailedError') {
      failures.push(
        `ambient network denial: expected a program failure, got ${networkOutcome.tag}`,
      )
    }

    // A non-completing pass must not outlive its deadline (ADR-0017 §9.1):
    // an asynchronously suspended program returns a typed termination and
    // never a fabricated result. workerd's own hang detection may terminate
    // the loaded worker before the executor-owned wall-clock deadline fires,
    // so either typed termination satisfies the boundary.
    const deadlineOutcome = yield* runOutcome(
      request('async () => { await new Promise(() => {}); return 1; }', {
        limits: CodeExecutionLimits.make({ ...baseLimits, maxWallTime: Duration.seconds(5) }),
      }),
      layer,
    )

    if (
      !['CodeExecutionTimeoutError', 'CodeExecutorTerminatedError'].includes(deadlineOutcome.tag)
    ) {
      failures.push(
        `non-completing pass: expected a typed termination, got ${deadlineOutcome.tag}`,
      )
    }

    // End-to-end host composition through the real Worker Loader RPC.
    const namespace = CodeExecutionNamespace.make({ name: 'warehouse', methods: ['query'] })

    // Regression: https://github.com/yielded-dev/agent/commit/1dd006748
    // Run through Worker Loader: JSON transport erases an Error's string conversion,
    // hiding the host's recovery instruction when generated code catches String(error).
    const failure = { _tag: 'PolicyDenied', message: 'Observe again', dispatch: 'not-dispatched' }

    const caught = yield* runOutcome(
      request(
        'async () => { try { await warehouse.query({}); } catch (error) { return { caught: error, display: String(error) }; } }',
        { namespaces: [namespace] },
      ),
      layer,
      { call: () => Effect.succeed(CodeHostCallFailure.make({ error: failure })) },
    )

    if (
      caught.tag !== 'success' ||
      !Predicate.isObject(caught.detail) ||
      JSON.stringify(caught.detail.value) !==
        JSON.stringify({ caught: failure, display: JSON.stringify(failure) })
    ) {
      failures.push(`caught host failure lost its recovery details: ${JSON.stringify(caught)}`)
    }

    const resultLimit = CodeExecutionLimits.make({
      ...baseLimits,
      maxHostCallResultBytes: 128,
    })

    for (
      const [label, hostCallResult] of [
        ['success', CodeHostCallSuccess.make({ value: 'x'.repeat(256) })],
        [
          'failure',
          CodeHostCallFailure.make({ error: { _tag: 'OversizedFailure', detail: 'x'.repeat(256) } }),
        ],
      ] as const
    ) {
      const outcome = yield* runOutcome(
        request('async () => warehouse.query({})', {
          namespaces: [namespace],
          limits: resultLimit,
        }),
        layer,
        { call: () => Effect.succeed(hostCallResult) },
      )

      if (
        outcome.tag !== 'CodeOutputLimitError' ||
        !Predicate.isObject(outcome.detail) ||
        outcome.detail.surface !== 'host-call-result'
      ) {
        failures.push(
          `oversized host ${label}: expected a host-call-result limit error, got ${JSON.stringify(outcome)}`,
        )
      }
    }

    return failures
  })

const outcomeOf = (
  loader: WorkerLoader,
  owner: string,
  source: string,
  options: {
    readonly limits?: Partial<CodeExecutionLimits>
    readonly host?: CodeExecutionHost['Service']
  } = {},
) =>
  runOutcome(
    request(source, {
      namespaces: [CodeExecutionNamespace.make({ name: 'warehouse', methods: ['query', 'slow'] })],
      limits: CodeExecutionLimits.make({ ...baseLimits, ...options.limits }),
    }),
    dynamicWorkerCodeExecutorLayer({ loader, owner }),
    options.host ?? unusedHost,
  )

const runInterpreterScenarios = Effect.fnUntraced(
  function*(env: WorkerEnv) {
    const loader = countLoads(env.LOADER)
    const order: Array<string> = []
    const release = yield* Deferred.make<void>()

    const host: CodeExecutionHost['Service'] = {
      call: Effect.fnUntraced(function*({ method, argument }) {
        if (method === 'slow') yield* Deferred.await(release)
        order.push(`${method}:${JSON.stringify(argument)}`)
        if (argument === 'after') yield* Deferred.succeed(release, undefined)

        return CodeHostCallSuccess.make({ value: argument })
      }),
    }

    for (let index = 0; index < 14; index += 1) {
      yield* outcomeOf(loader, 'ann', `async () => ${index}`)
    }
    const loadsForFourteenPrograms = loader.ids.length

    yield* outcomeOf(loader, 'bob', 'async () => 1')
    const loadsForTwoOwners = new Set(loader.ids).size

    return {
      loadsForFourteenPrograms,
      loadsForTwoOwners,
      fastCallWakesProgramWhileSlowOneRuns: yield* outcomeOf(
        loader,
        'ann',
        `async () => {
          const slow = warehouse.slow('slow');
          const kept = Array.from({ length: 2000 }, (_, id) => ({ id }));
          const first = await warehouse.query('first');
          const after = await warehouse.query('after');
          return [first, after, await slow, kept.length];
        }`,
        { host },
      ),
      order: [...order],
      globalsOfOneProgramReachTheNext: [
        yield* outcomeOf(
          loader,
          'ann',
          `async () => { globalThis.leak = 'secret'; Array.prototype.map = null; return 1 }`,
        ),
        yield* outcomeOf(loader, 'ann', `async () => [typeof globalThis.leak, [1].map((n) => n + 1)]`),
      ],
      reach: yield* outcomeOf(
        loader,
        'ann',
        `async () => {
          const names = ['fetch', 'connect', 'process', 'require', 'WebAssembly', 'caches', 'WebSocket', 'navigator', 'Worker'];
          const make = (async () => {}).constructor;
          return [...names.map((name) => typeof globalThis[name]), await make('return typeof fetch')()];
        }`,
      ),
      failingLine: yield* outcomeOf(
        loader,
        'ann',
        `async () => {
        const hits = { items: [] }
        await null
        return hits.slice(0, 2)
      }`,
      ),
      forgedSettlement: yield* outcomeOf(
        loader,
        'ann',
        `async () => {
          const key = Symbol.for('codeMode');
          const seen = [typeof globalThis[key]];
          try { Object.defineProperty(globalThis, key, { value: 1 }); seen.push('replaced') } catch { seen.push('refused') }
          Map.prototype.get = () => { throw new Error('taken') };
          return [...seen, await warehouse.query('real')];
        }`,
        { host },
      ),
      forgotToAwait: yield* outcomeOf(loader, 'ann', `async () => { warehouse.query('lost'); return 'done' }`, {
        host,
      }),
      endlessLoop: yield* outcomeOf(loader, 'ann', 'async () => { for (;;) {} }', { limits: { cpuMillis: 200 } }),
      memory: yield* outcomeOf(
        loader,
        'ann',
        `async () => { const a = []; for (;;) a.push('y'.repeat(100000) + a.length) }`,
      ),
      afterTheLimits: yield* outcomeOf(loader, 'ann', `async () => 'still here'`),
      caughtLogLimit: yield* outcomeOf(
        loader,
        'ann',
        `async () => { try { console.log('x'.repeat(4096)) } catch {} return 'hidden' }`,
        { limits: { maxLogBytes: 1024 } },
      ),
      settledNever: yield* outcomeOf(loader, 'ann', 'async () => { await new Promise(() => {}) }'),
    }
  },
)

export class CodeModeExecutorObject extends DurableObject<WorkerEnv> {
  readonly #runtime: ManagedRuntime.ManagedRuntime<CodeExecutor, never>

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env)
    this.#runtime = ManagedRuntime.make(executorLayerFor(this.env))
  }

  async prime(): Promise<void> {
    await this.ctx.storage.put('marker', 'executor')
    await this.#runtime.runPromise(
      Effect.promise(() => this.ctx.storage.get('marker')).pipe(
        Effect.andThen(CodeExecutor),
        Effect.asVoid,
      ),
    )
  }

  async run(): Promise<{ readonly tag: string; readonly value: unknown }> {
    await this.ctx.storage.put('marker', 'executor')
    const namespace = CodeExecutionNamespace.make({ name: 'warehouse', methods: ['query'] })

    const host: CodeExecutionHost['Service'] = {
      call: () =>
        Effect.promise(() => this.ctx.storage.get<string>('marker')).pipe(
          Effect.map((value) => CodeHostCallSuccess.make({ value })),
        ),
    }

    return this.#runtime.runPromise(
      executeOutcome(
        request("async () => warehouse.query({ sql: 'select 1' })", {
          namespaces: [namespace],
        }),
        host,
      ).pipe(
        Effect.map((outcome) => ({
          tag: outcome.tag,
          value: Predicate.isObject(outcome.detail) && 'value' in outcome.detail
            ? outcome.detail.value
            : null,
        })),
      ),
    )
  }
}

interface CodeModeExecutorStub {
  readonly prime: () => Promise<void>
  readonly run: () => Promise<{ readonly tag: string; readonly value: unknown }>
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    try {
      if (new URL(request.url).pathname === '/durable-object-host-call') {
        const first = env.CODE_MODE_EXECUTORS.getByName('first') as unknown as CodeModeExecutorStub

        const second = env.CODE_MODE_EXECUTORS.getByName(
          'second',
        ) as unknown as CodeModeExecutorStub

        await first.prime()
        await second.prime()
        const outcomes = [await second.run(), await first.run()]

        return Response.json({ outcomes })
      }
      if (new URL(request.url).pathname === '/conformance') {
        const results = await Effect.runPromise(
          Effect.forEach(
            codeExecutorConformanceCases({ implementation: dynamicWorkerImplementation }),
            ({ name, run }) =>
              run.pipe(
                Effect.provide(executorLayerFor(env)),
                Effect.match({ onSuccess: () => `${name}: passed`, onFailure: ({ message }) => `${name}: ${message}` }),
              ),
          ),
        )

        return Response.json(results)
      }
      if (new URL(request.url).pathname === '/interpreter') {
        return Response.json(await Effect.runPromise(runInterpreterScenarios(env)))
      }
      if (new URL(request.url).pathname === '/program-corpus') {
        const outcomes = await Effect.runPromise(runProgramCorpus(env))

        return Response.json({ outcomes })
      }
      const failures = await Effect.runPromise(runAllChecks(env))

      return Response.json({ failures })
    } catch (cause) {
      const detail = cause instanceof Error
        ? `${cause.constructor.name}: ${cause.message}\n${String(cause)}`
        : String(cause)

      return Response.json({ failures: [`worker threw: ${detail.slice(0, 2_000)}`] })
    }
  },
}
