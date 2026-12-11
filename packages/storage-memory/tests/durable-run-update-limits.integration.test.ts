import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import { MemorySubmissionLedgerLive } from '@systemfsoftware/agent-storage-memory/memory-submission-ledger'
import { MemoryThreadStoreLive } from '@systemfsoftware/agent-storage-memory/memory-thread-store'
import * as Agent from '@systemfsoftware/agent/agent'
import { DurableWorkerBinding } from '@systemfsoftware/agent/agent-registration'
import { ContextCompactor } from '@systemfsoftware/agent/context-compactor'
import { DurableAgentRuntime, DurableRuntimeConfig } from '@systemfsoftware/agent/durable-agent-runtime'
import { DurableRuntimeFailpoint } from '@systemfsoftware/agent/durable-failpoint'
import { ThreadId } from '@systemfsoftware/agent/identifiers'
import { AgentUpdateEmitted, DefinitionDigests, DeploymentId, Digest, ProducerId } from '@systemfsoftware/agent/records'
import { runIdForSubmission } from '@systemfsoftware/agent/run-journal'
import { RunToolAuthorization } from '@systemfsoftware/agent/run-options'
import { layer as runStorageLayer } from '@systemfsoftware/agent/run-storage'
import { IdempotencyKey, Principal, type RunSettings } from '@systemfsoftware/agent/submission-ledger'
import { ThreadRead, ThreadStore } from '@systemfsoftware/agent/thread-store'
import { ToolReconciler } from '@systemfsoftware/agent/tool-reconciler'
import { ToolResultBounds } from '@systemfsoftware/agent/tool-result'
import { WakeScheduler } from '@systemfsoftware/agent/wake-scheduler'
import { Gherkin, Given, it, makeFeature, Then, When } from '@systemfsoftware/effect-gherkin-spec'
import * as LanguageModel from 'effect/ai/LanguageModel'
import * as Model from 'effect/ai/Model'
import type * as Response from 'effect/ai/Response'
import * as Toolkit from 'effect/ai/Toolkit'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'

/** The subset of `RunSettings.updates` these scenarios vary. */
type UpdateLimits = NonNullable<RunSettings['updates']>

interface Submission {
  /** Names the Thread these scenarios use. */
  readonly subject: string
  /** `undefined` leaves `RunSettings` unset, so the engine's own defaults apply. */
  readonly limits?: UpdateLimits
}

const layer = Layer.mergeAll(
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

const updates = [{ id: 'update-1', value: 'first' }, { id: 'update-2', value: 'second' }]

/** A model that emits one update per Turn, then answers in plain text. */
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
          const next = updates[requests]
          requests++

          return Stream.fromIterable<Response.StreamPartEncoded>(
            requests > updates.length
              ? [
                { type: 'text-start', id: 'answer' },
                { type: 'text-delta', id: 'answer', delta: '"done"' },
                { type: 'text-end', id: 'answer' },
                { ...finish, reason: 'stop' },
              ]
              : [
                { type: 'tool-call' as const, id: next.id, name: 'emit_update', params: { value: next.value } },
                finish,
              ],
          )
        },
      })
    }),
  ),
)

/** Submit the Run through the durable runtime and process it to settlement. */
const runWith = Effect.fnUntraced(function*({ subject, limits }: Submission) {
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
        maxTurns: 5,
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
    threadId: ThreadId.make(`update-limits-${subject}`),
    principal: Principal.make('test'),
    idempotencyKey: IdempotencyKey.make('first'),
    definitions,
    ...(limits === undefined ? {} : { runSettings: { updates: limits } }),
  })

  const exit = yield* runtime.processThreadHead(receipt.threadId).pipe(Effect.exit)
  if (Exit.isFailure(exit)) return yield* Effect.die(exit.cause)

  const records = yield* Stream.runCollect(
    store.read(ThreadRead.make({ threadId: receipt.threadId, limit: 100 })),
  )
  const ids = records.flatMap(({ record }) =>
    Schema.is(AgentUpdateEmitted)(record.payload) ? [record.payload.update.updateId] : []
  )

  return { ids, runId: runIdForSubmission(receipt.submissionId) }
})

const Feature = makeFeature({ it })

Feature('A durable submission bounds the updates its Run accepts')
  .withScenarioLayer(layer)
  .body(({ scenario }) => {
    scenario(
      'A submission that accepts at most one update accepts only the first',
      Gherkin.Do.pipe(
        Given('a Run whose submission bounds accepted updates to one')(
          'submission',
          () => Effect.succeed<Submission>({ subject: 'max-count', limits: { maxCount: 1 } }),
        ),
        When('the durable runtime processes the submitted Run')('run', ({ submission }) => runWith(submission)),
        Then("only the first Turn's update is accepted")((scope, expect) =>
          expect(scope.run.ids).toEqual([`tool:${scope.run.runId}:update-1`])
        ),
      ),
    )

    scenario(
      'A submission whose byte ceiling fits one update accepts only the first',
      Gherkin.Do.pipe(
        Given('a Run whose submission bounds accepted updates to eight bytes')(
          'submission',
          () => Effect.succeed<Submission>({ subject: 'max-bytes', limits: { maxBytes: 8 } }),
        ),
        When('the durable runtime processes the submitted Run')('run', ({ submission }) => runWith(submission)),
        Then("only the first Turn's update is accepted")((scope, expect) =>
          expect(scope.run.ids).toEqual([`tool:${scope.run.runId}:update-1`])
        ),
      ),
    )

    scenario(
      'A submission that declares no limits keeps the engine defaults',
      Gherkin.Do.pipe(
        Given('a Run whose submission declares no accepted-update limits')(
          'submission',
          () => Effect.succeed<Submission>({ subject: 'defaults' }),
        ),
        When('the durable runtime processes the submitted Run')('run', ({ submission }) => runWith(submission)),
        Then("both Turns' updates are accepted")((scope, expect) =>
          expect(scope.run.ids).toEqual([
            `tool:${scope.run.runId}:update-1`,
            `tool:${scope.run.runId}:update-2`,
          ])
        ),
      ),
    )
  })
