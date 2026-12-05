import { BunRuntime } from '@effect/platform-bun'
import {
  type CodeExecutorConformanceCase,
  codeExecutorConformanceCases,
} from '@systemfsoftware/agent-testing/code-executor-conformance'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'

import {
  microVmCodeExecutorImplementation,
  microVmCodeExecutorLayer,
} from '@systemfsoftware/agent-platform-bun/code-executor'

class ConformanceFailed
  extends Schema.TaggedError<ConformanceFailed, { readonly brand: unique symbol }>()('ConformanceFailed', {
    failures: Schema.Array(Schema.String),
  })
{
  get message() {
    return `${this.failures.length} conformance case(s) failed: ${this.failures.join(', ')}`
  }
}

const layer = microVmCodeExecutorLayer()

const runCase = (conformanceCase: CodeExecutorConformanceCase): Effect.Effect<string | undefined> =>
  conformanceCase.run.pipe(
    Effect.provide(layer),
    Effect.exit,
    Effect.map((exit) => (Exit.isSuccess(exit) ? undefined : conformanceCase.name)),
  )

const report = Effect.gen(function*() {
  const cases = codeExecutorConformanceCases({
    implementation: microVmCodeExecutorImplementation,
  })
  const results = yield* Effect.forEach(cases, runCase, { concurrency: 1 })
  const failures = results.filter((name): name is string => name !== undefined)

  if (failures.length === 0) {
    return yield* Console.log(`CodeExecutorConformance passed ${cases.length}/${cases.length} cases on Bun`)
  }

  return yield* ConformanceFailed.make({ failures })
})

BunRuntime.runMain(report)
