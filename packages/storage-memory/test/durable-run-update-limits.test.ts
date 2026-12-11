import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import { expect, it } from '@effect/vitest'
import * as Agent from '@systemfsoftware/agent/agent'
import { DurableWorkerBinding } from '@systemfsoftware/agent/agent-registration'
import { ContextCompactor } from '@systemfsoftware/agent/context-compactor'
import { DurableAgentRuntime, DurableRuntimeConfig } from '@systemfsoftware/agent/durable-agent-runtime'
import { DurableRuntimeFailpoint } from '@systemfsoftware/agent/durable-failpoint'
import { ThreadId } from '@systemfsoftware/agent/identifiers'
import { DefinitionDigests, DeploymentId, Digest, ProducerId } from '@systemfsoftware/agent/records'
import { runIdForSubmission } from '@systemfsoftware/agent/run-journal'
import { RunToolAuthorization } from '@systemfsoftware/agent/run-options'
import { layer as runStorageLayer } from '@systemfsoftware/agent/run-storage'
import { IdempotencyKey, Principal, type RunSettings } from '@systemfsoftware/agent/submission-ledger'
import { ThreadRead, ThreadStore } from '@systemfsoftware/agent/thread-store'
import { ToolReconciler } from '@systemfsoftware/agent/tool-reconciler'
import { ToolResultBounds } from '@systemfsoftware/agent/tool-result'
import { WakeScheduler } from '@systemfsoftware/agent/wake-scheduler'
import * as LanguageModel from 'effect/ai/LanguageModel'
import * as Model from 'effect/ai/Model'
import type * as Response from 'effect/ai/Response'
import * as Toolkit from 'effect/ai/Toolkit'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import * as TestClock from 'effect/testing/TestClock'

import { MemorySubmissionLedgerLive } from '../src/MemorySubmissionLedger'
import { MemoryThreadStoreLive } from '../src/MemoryThreadStore'

const base = Layer.mergeAll(
  MemorySubmissionLedgerLive.pipe(Layer.provideMerge(MemoryThreadStoreLive)),
  WakeScheduler.layerNoop,
  DurableRuntimeFailpoint.layer,
  ToolReconciler.uncertain,
  DurableRuntimeConfig.layer({
    deploymentId: DeploymentId.make('update-limits'),
    producerId: ProducerId.make('update-limits'),
  }),
).pipe(Layer.provideMerge(NodeCrypto.layer))

const finish = {
  type: 'finish',
  reason: 'tool-calls',
  usage: { inputTokens: { total: 100 }, outputTokens: { total: 10 } },
} satisfies Response.StreamPartEncoded

const twoUpdates = [{ id: 'update-1', value: 'first' }, { id: 'update-2', value: 'second' }]

const scriptedModel = Model.make(
  'scripted',
  'update-limits',
  Layer.effect(
    LanguageModel.LanguageModel,
    Effect.gen(function*() {
      let requests = 0

      return yield* LanguageModel.make({
        generateText: () => Effect.succeed([]),
        streamText: () => {
          requests++

          return Stream.fromIterable<Response.StreamPartEncoded>(
            requests === 1
              ? [
                ...twoUpdates.map(({ id, value }) => ({
                  type: 'tool-call' as const,
                  id,
                  name: 'emit_update',
                  params: { value },
                })),
                finish,
              ]
              : [
                { type: 'text-start', id: 'answer' },
                { type: 'text-delta', id: 'answer', delta: '"done"' },
                { type: 'text-end', id: 'answer' },
                { ...finish, reason: 'stop' },
              ],
          )
        },
      })
    }),
  ),
)

const runWith = (runSettings: RunSettings) =>
  Effect.gen(function*() {
    const store = yield* ThreadStore
    const digest = yield* Schema.decodeEffect(Digest)('a'.repeat(64))
    const definitions = DefinitionDigests.make({ agent: digest, model: digest, tools: digest })

    const agent = Agent.withModel(
      Agent.make('update-limits', {
        input: Schema.String,
        output: Schema.String,
        updates: Schema.String,
        instructions: 'Emit progress, then finish.',
        toolkit: Toolkit.empty,
        policy: {
          maxTurns: 3,
          maxToolCalls: 10,
          maxDuration: '30 seconds',
          toolResultBounds: ToolResultBounds.make({ maxBytes: 262144 }),
        },
      }),
      scriptedModel,
    )

    const binding = yield* DurableWorkerBinding.make(agent, definitions)

    const runtime = yield* DurableAgentRuntime.pipe(
      Effect.provide(
        DurableAgentRuntime.layerWithBindings([binding]).pipe(
          Layer.provide(runStorageLayer),
          Layer.provide(Layer.mergeAll(RunToolAuthorization.allowAll, ContextCompactor.layerRollover)),
        ),
      ),
    )

    const receipt = yield* runtime.submit(agent, 'go', {
      threadId: ThreadId.make(`update-limits-${runSettings.updates?.maxCount ?? runSettings.updates?.maxBytes}`),
      principal: Principal.make('test'),
      idempotencyKey: IdempotencyKey.make('first'),
      definitions,
      runSettings,
    })

    const running = yield* runtime
      .processThreadHead(receipt.threadId)
      .pipe(Effect.exit, Effect.forkChild)

    yield* TestClock.adjust('10 seconds')
    const exit = yield* Fiber.join(running)
    if (Exit.isFailure(exit)) return yield* Effect.die(exit.cause)

    const records = yield* Stream.runCollect(
      store.read(ThreadRead.make({ threadId: receipt.threadId, limit: 100 })),
    )
    const ids = records.map(({ record }) => record.payload).filter((payload) => payload._tag === 'AgentUpdateEmitted')
      .map(
        (payload) => payload._tag === 'AgentUpdateEmitted' ? payload.update.updateId : '',
      )

    return { ids, runId: runIdForSubmission(receipt.submissionId) }
  }).pipe(Effect.provide(base))

it.effect('a Run accepts updates only within the submitted maxCount', () =>
  Effect.gen(function*() {
    const { ids, runId } = yield* runWith({ updates: { maxCount: 1 } })

    expect(ids).toEqual([`tool:${runId}:update-1`])
  }))

it.effect('a Run accepts updates only within the submitted maxBytes', () =>
  Effect.gen(function*() {
    const { ids, runId } = yield* runWith({ updates: { maxBytes: 8 } })

    expect(ids).toEqual([`tool:${runId}:update-1`])
  }))
