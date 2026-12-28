import { CloudflareThreadClient } from '@systemfsoftware/agent-platform-cloudflare/cloudflare-thread-client'
import { type Receipt } from '@systemfsoftware/agent/durable-agent-runtime'
import type { CanonicalSequence } from '@systemfsoftware/agent/records'
import { ApprovalDecisionCommand } from '@systemfsoftware/agent/submission-ledger'
import { runInDurableObject } from 'cloudflare:test'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Schedule from 'effect/Schedule'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ProgressWaitRegistry } from '../src/internal/progress-wait'
import { approvalDefinition, BOOK_TOOL_CALL_ID, decodeThreadId, submitOptions } from './fixtures'
import {
  allSettled,
  anyInState,
  awaitReconstructedProgressWaiter,
  drainAlarmsUntil,
  forgetTouchedObjects,
  quiesceTouchedObjects,
  readCanonical,
  runClient,
  runClientFiber,
  stubFor,
} from './harness'
import type { TestThreadObject } from './worker'
let laneCounter = 0
const lane = (label: string): string => `cf-progress-${label}-${laneCounter++}`

const progressStub = (thread: string) => stubFor(thread) as DurableObjectStub<TestThreadObject>

const submitApproval = (thread: string) =>
  runClient(
    Effect.gen(function*() {
      const client = yield* CloudflareThreadClient

      return yield* client.submit(
        { definition: approvalDefinition },
        { question: 'hold for approval', ref: thread },
        submitOptions(thread, `${thread}-key`),
      )
    }),
  )

const prepareApproval = async (
  thread: string,
): Promise<{ readonly receipt: Receipt; readonly cursor: CanonicalSequence }> => {
  const receipt = await submitApproval(thread)

  await drainAlarmsUntil(thread, anyInState(thread, 'suspended'))
  const cursor = (await readCanonical(thread)).at(-1)?.sequence

  if (cursor === undefined) throw new Error('approval lane did not materialize canonical history')

  return { receipt, cursor }
}

const approve = (thread: string, receipt: Receipt) =>
  runClient(
    Effect.gen(function*() {
      const client = yield* CloudflareThreadClient

      return yield* client.resolveApproval(
        decodeThreadId(thread),
        ApprovalDecisionCommand.make({
          submissionId: receipt.submissionId,
          toolCallId: BOOK_TOOL_CALL_ID,
          decision: 'approved',
          resolver: '#94-test-approver',
          reason: 'release the durable progress test',
        }),
      )
    }),
  )

const awaitProgressEffect = Effect.fnUntraced(function*(
  thread: string,
  afterSequence: CanonicalSequence,
) {
  const client = yield* CloudflareThreadClient
  const threadId = decodeThreadId(thread)

  // A maintenance hint may leave canonical history unchanged.
  for (;;) {
    yield* client.awaitProgress(threadId, afterSequence)
    // The eviction can land between the wait's answer and this read, which only `awaitProgress` re-issues itself.
    const records = yield* client.readPage(threadId, { afterSequence, limit: 1 }).pipe(
      Effect.retry({
        while: (error) => 'retryable' in error && error.retryable === true,
        schedule: Schedule.exponential('10 millis'),
        times: 5,
      }),
    )

    if (records.length > 0) return
  }
})

describe('#94 Cloudflare durable progress wait', () => {
  beforeEach(forgetTouchedObjects)
  afterEach(quiesceTouchedObjects)

  it('broadcasts cancellation across duplicate and late transport attempts', async () => {
    const completed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const registry = yield* ProgressWaitRegistry
          const first = yield* registry.subscribe('duplicate-attempt')
          const second = yield* registry.subscribe('duplicate-attempt')

          yield* registry.cancel('duplicate-attempt')
          yield* Effect.all([first, second], { concurrency: 'unbounded' })
          const retriedAfterCancel = yield* registry.subscribe('duplicate-attempt')

          yield* retriedAfterCancel

          yield* registry.cancel('late-attempt')
          const lateFirst = yield* registry.subscribe('late-attempt')
          const lateSecond = yield* registry.subscribe('late-attempt')

          yield* Effect.all([lateFirst, lateSecond], { concurrency: 'unbounded' })

          return true
        }),
      ).pipe(Effect.provide(ProgressWaitRegistry.layer)),
    )

    expect(completed).toBe(true)
  })

  it('keeps cancellation tombstones after old attempt scopes close and removes only their waiters', () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const registry = yield* ProgressWaitRegistry
          const closed = yield* Effect.scoped(registry.subscribe('reused-id'))
          const live = yield* registry.subscribe('reused-id')

          yield* registry.cancel('reused-id')
          yield* live
          const detached = yield* Effect.forkChild(closed, { startImmediately: true })

          expect(detached.pollUnsafe()).toBeUndefined()
          yield* Fiber.interrupt(detached)

          yield* Effect.scoped(
            Effect.gen(function*() {
              const active = yield* registry.subscribe('cancelled-before-close')

              yield* registry.cancel('cancelled-before-close')
              yield* active
            }),
          )
          yield* yield* registry.subscribe('cancelled-before-close')
        }),
      ).pipe(Effect.provide(ProgressWaitRegistry.layer)),
    ))

  it('reconnects after eviction, reconstructs the wait, and rechecks durable authority', async () => {
    const thread = lane('eviction')
    const approval = await prepareApproval(thread)
    const cursor = approval.cursor

    const waiting = runClientFiber(awaitProgressEffect(thread, cursor))

    await progressStub(thread).awaitProgressSubscribed(1)
    const priorIncarnation = await progressStub(thread).progressIncarnation()

    await runInDurableObject(stubFor(thread), (_instance, state) => {
      state.abort('#94 forced wait eviction')
    }).catch(() => undefined)

    const surfaceClientWaitFailure = Fiber.join(waiting).pipe(Effect.flatMap(() => Effect.never))

    const reconstructedIncarnation = await Effect.runPromise(
      Effect.raceFirst(
        Effect.promise(() => awaitReconstructedProgressWaiter(thread, priorIncarnation, 1)),
        surfaceClientWaitFailure,
      ),
    )

    expect(reconstructedIncarnation).not.toBe(priorIncarnation)
    await approve(thread, approval.receipt)
    await Effect.runPromise(Fiber.join(waiting))
    await drainAlarmsUntil(thread, allSettled(thread))
    const after = await readCanonical(thread)

    expect(after.some((record) => record.sequence > cursor)).toBe(true)
  }, 20_000)
})
