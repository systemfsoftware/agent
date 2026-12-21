import { describe, expect, it } from '@effect/vitest'
import { RunId, ThreadId } from '@systemfsoftware/agent/identifiers'
import { PageCaptureTargetUrl } from '@systemfsoftware/agent/page-capture'
import { PageInspectionRequest } from '@systemfsoftware/agent/page-inspection'
import { layerMemory, Store as ConversationStore, ThreadAppend, toPrompt } from '@systemfsoftware/agent/thread'
import * as Prompt from 'effect/ai/Prompt'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Schema from 'effect/Schema'

const threadId = Schema.decodeSync(ThreadId)('trip-1')
const runId = Schema.decodeSync(RunId)('run-1')

const textMessage = (role: 'system' | 'user' | 'assistant', content: string): Prompt.Message => {
  const [message] = Prompt.make([{ role, content }]).content

  if (message === undefined) {
    throw new Error('Expected Prompt.make to preserve its single input message')
  }

  return message
}

describe('capability contracts', () => {
  it.effect('releases an interrupted history transaction without publishing its suffix', () =>
    Effect.gen(function*() {
      const threads = yield* ConversationStore

      yield* threads.create(threadId)

      const base = yield* threads.append(
        threadId,
        ThreadAppend.make({ message: textMessage('user', 'base') }),
      )

      const history = Prompt.fromMessages([
        ...toPrompt(base).content,
        textMessage('assistant', 'suffix'),
      ])

      const clock = yield* Clock.Clock

      {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let finalized = false

        const timestamp = Effect.acquireUseRelease(
          Effect.void,
          () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          () =>
            Effect.sync(() => {
              finalized = true
            }),
        )

        const record = threads
          .recordHistory(threadId, runId, history)
          .pipe(Effect.provideService(Clock.Clock, { ...clock, currentTimeMillis: timestamp }))

        const fiber = yield* record.pipe(Effect.forkChild)

        yield* Deferred.await(entered)
        yield* Fiber.interrupt(fiber)
        expect(finalized).toBe(true)
        expect(yield* threads.snapshot(threadId)).toEqual(base)
      }
      const committed = yield* threads.recordHistory(threadId, runId, history)

      expect(committed.nextSequence).toBe(2)
      expect(committed.messages).toHaveLength(2)
    }).pipe(Effect.provide(layerMemory)))
})

describe('page target schema contracts', () => {
  const inspection = (url: string) =>
    Schema.decodeExit(PageInspectionRequest)({
      url,
      navigationTimeoutMillis: 5_000,
      viewports: [
        {
          name: 'desktop',
          viewport: { width: 1440, height: 900 },
          format: { _tag: 'PageScreenshotPng' },
          fullPage: false,
        },
      ],
      ignoreFailedRequests: [],
      limits: {
        maxFindings: 10,
        maxFailedRequests: 10,
        maxScreenshotBytes: 1_024,
        maxScriptResultBytes: 1_024,
      },
    })

  it.each(['http://localhost:3000/preview', 'https://example.com/app?tab=home'])(
    'accepts credential-free http(s) target %s for capture and inspection',
    (url) => {
      expect(Exit.isSuccess(Schema.decodeExit(PageCaptureTargetUrl)(url))).toBe(true)
      expect(Exit.isSuccess(inspection(url))).toBe(true)
    },
  )

  it.each(['ftp://example.com/app', 'http://user:secret@localhost:3000/preview', 'javascript:alert(1)'])(
    'rejects non-http(s) or credentialed target %s for capture and inspection',
    (url) => {
      expect(Exit.isSuccess(Schema.decodeExit(PageCaptureTargetUrl)(url))).toBe(false)
      expect(Exit.isSuccess(inspection(url))).toBe(false)
    },
  )
})
