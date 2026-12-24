import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import { describe, expect, it, layer } from '@effect/vitest'
import * as Agent from '@systemfsoftware/agent/agent'
import * as AgentRuntime from '@systemfsoftware/agent/agent-runtime'
import { type DurableAgUiEvent, projectDurableAgUi, toDurableAgUiEvents } from '@systemfsoftware/agent/agui'
import { CLEARED_TOOL_RESULT, contextWindowId, contextWindowMessage } from '@systemfsoftware/agent/compaction'
import { ReceiptId, RunId, SettlementId, SubmissionId, ThreadId, ToolCallId } from '@systemfsoftware/agent/identifiers'
import type { CanonicalBatch } from '@systemfsoftware/agent/records'
import {
  AbortRequested,
  AgentUpdateEmitted,
  BatchId,
  CanonicalRecordEnvelope,
  CanonicalSequence,
  DeploymentId,
  Digest,
  ModelResponseRecorded,
  ObservationOffset,
  ProducerId,
  RecordEnvelope,
  RecordId,
  RunStartedRecord,
  SubmissionSettled,
  SubmissionSettledRecord,
  ToolCallUnknown,
  ToolOperation,
  UserInputRecorded,
} from '@systemfsoftware/agent/records'
import {
  projectRunJournal,
  projectRunJournalStream,
  promptFromCanonicalRecords,
  runIdForSubmission,
  toolCallUnknownRecordId,
  turnCanonicalBatch,
  turnIdForRun,
  turnResponseBatch,
  turnResultsBatch,
} from '@systemfsoftware/agent/run-journal'
import { ThreadHistory } from '@systemfsoftware/agent/thread-history'
import { Selection, Snapshot } from '@systemfsoftware/agent/tool-exposure'
import * as LanguageModel from 'effect/ai/LanguageModel'
import * as Model from 'effect/ai/Model'
import * as Prompt from 'effect/ai/Prompt'
import type * as Response from 'effect/ai/Response'
import * as Tool from 'effect/ai/Tool'
import * as Toolkit from 'effect/ai/Toolkit'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Ref from 'effect/Ref'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'

import { makeJournalMetadata } from '../../src/durable/internal/journal-metadata'

const SUBMISSION_ID = Schema.decodeSync(SubmissionId)('submission-journal')
const RUN_ID = runIdForSubmission(SUBMISSION_ID)
const LATER_RUN_ID = runIdForSubmission(Schema.decodeSync(SubmissionId)('submission-later'))
const RUN_NONE_ID = runIdForSubmission(Schema.decodeSync(SubmissionId)('none'))
const CALL_ONE = Schema.decodeSync(ToolCallId)('call-1')
const CALL_TWO = Schema.decodeSync(ToolCallId)('call-2')
const PRODUCER_ID = Schema.decodeSync(ProducerId)('producer-journal')
const DEPLOYMENT_ID = Schema.decodeSync(DeploymentId)('deployment-journal')
const CREATED_AT = DateTime.toUtc(DateTime.makeUnsafe(1_000))
const THREAD_ID = Schema.decodeSync(ThreadId)('thread-journal')

/** One tool-declaring Turn: instructions + input + assistant declaration + two tool results. */
const toolTurnAppended: ReadonlyArray<Prompt.Message> = [
  Prompt.makeMessage('system', { content: 'Answer as JSON.' }),
  Prompt.makeMessage('user', {
    content: [Prompt.makePart('text', { text: '{"question":"book?"}' })],
  }),
  Prompt.makeMessage('assistant', {
    content: [
      Prompt.makePart('tool-call', {
        id: 'call-1',
        name: 'book_flight',
        params: { destination: 'Kyoto' },
        providerExecuted: false,
      }),
      Prompt.makePart('tool-call', {
        id: 'call-2',
        name: 'book_lodging',
        params: { nights: 3 },
        providerExecuted: false,
      }),
    ],
  }),
  Prompt.makeMessage('tool', {
    content: [
      Prompt.makePart('tool-result', {
        id: 'call-1',
        name: 'book_flight',
        result: { bookingRef: 'flight-42' },
        isFailure: false,
        providerExecuted: false,
      }),
      Prompt.makePart('tool-result', {
        id: 'call-2',
        name: 'book_lodging',
        result: { bookingRef: 'lodging-7' },
        isFailure: false,
        providerExecuted: false,
      }),
    ],
  }),
]

const completionTurnAppended: ReadonlyArray<Prompt.Message> = [
  Prompt.makeMessage('assistant', {
    content: [
      Prompt.makePart('tool-call', {
        id: 'call-1',
        name: 'post_message',
        params: { message: 'Your flight is booked.' },
        providerExecuted: false,
      }),
    ],
  }),
  Prompt.makeMessage('tool', {
    content: [
      Prompt.makePart('tool-result', {
        id: 'call-1',
        name: 'post_message',
        result: { messageId: 'message-42' },
        isFailure: false,
        providerExecuted: false,
      }),
    ],
  }),
]

const finalTurnAppended: ReadonlyArray<Prompt.Message> = [
  Prompt.makeMessage('assistant', {
    content: [Prompt.makePart('text', { text: '{"answer":"Booked."}' })],
  }),
]

const turnInput = (
  messages: ReadonlyArray<Prompt.Message>,
  turn = 1,
  runId = RUN_ID,
  usage?: { readonly inputTokens: number; readonly outputTokens: number },
) => ({
  runId,
  turn,
  turnId: turnIdForRun(runId, turn),
  responseMessages: messages.filter((message) => message.role !== 'tool'),
  toolResults: messages.flatMap((message) =>
    message.role !== 'tool'
      ? []
      : message.content.flatMap((part) =>
        part.type !== 'tool-result'
          ? []
          : [
            {
              toolCallId: Schema.decodeSync(ToolCallId)(part.id),
              toolName: part.name,
              result: part.result,
              isFailure: part.isFailure,
            },
          ]
      )
  ),
  toolOperations: messages.flatMap((message) =>
    message.role !== 'assistant'
      ? []
      : message.content.flatMap((part) =>
        part.type === 'tool-call' && !part.providerExecuted
          ? [
            ToolOperation.make({
              toolCallId: Schema.decodeSync(ToolCallId)(part.id),
              toolName: part.name,
              executionClass: 'uncertain',
              executionKind: 'ordinary',
              replay: Digest.make('f'.repeat(64)),
            }),
          ]
          : []
      )
  ),
  producerId: PRODUCER_ID,
  deploymentId: DEPLOYMENT_ID,
  createdAt: CREATED_AT,
  ...(usage === undefined ? {} : { usage }),
})

const envelopeAt = (sequence: number, record: RecordEnvelope): CanonicalRecordEnvelope =>
  CanonicalRecordEnvelope.make({
    threadId: THREAD_ID,
    batchId: Schema.decodeSync(BatchId)(`batch-journal-${sequence}`),
    sequence: Schema.decodeSync(CanonicalSequence)(sequence),
    offset: Schema.decodeSync(ObservationOffset)(`memory:${sequence}`),
    record,
  })

const envelopesOf = (batches: ReadonlyArray<CanonicalBatch>): Array<CanonicalRecordEnvelope> => {
  const envelopes: Array<CanonicalRecordEnvelope> = []

  for (const batch of batches) {
    for (const record of batch.records) {
      envelopes.push(envelopeAt(envelopes.length + 1, record))
    }
  }

  return envelopes
}

const textOfPrompt = (prompt: Prompt.Prompt): string =>
  prompt.content
    .map((message) =>
      typeof message.content === 'string'
        ? message.content
        : message.content.map((part) => (part.type === 'text' ? part.text : '')).join('')
    )
    .join('\n')

const auditRecord = (
  recordId: string,
  payload: (typeof RecordEnvelope.Encoded)['payload'],
): RecordEnvelope =>
  Schema.decodeSync(RecordEnvelope)({
    recordId,
    family: 'thread',
    schemaVersion: 1,
    createdAt: '2026-08-12T12:00:00.000Z',
    deploymentId: 'deployment-journal',
    payload,
  })

const toolResults = (prompt: Prompt.Prompt): ReadonlyArray<unknown> =>
  prompt.content.flatMap((message) =>
    typeof message.content === 'string'
      ? []
      : message.content.flatMap((part) => (part.type === 'tool-result' ? [part.result] : []))
  )

describe('run journal batch split (plan §2.1)', () => {
  layer(NodeCrypto.layer)((it) => {
    it.effect('counts consecutive boundary refusals for resume', () =>
      Effect.gen(function*() {
        const refusal = {
          _tag: 'CodeModeFailure',
          errorTag: 'CodeSourceError',
          boundaryRefusal: true,
          message: 'SyntaxError: Unexpected token',
        }
        const refusalTurn: ReadonlyArray<Prompt.Message> = [
          Prompt.makeMessage('assistant', {
            content: [
              Prompt.makePart('tool-call', {
                id: 'call-1',
                name: 'run_program',
                params: { code: 'async () => {' },
                providerExecuted: false,
              }),
            ],
          }),
          Prompt.makeMessage('tool', {
            content: [
              Prompt.makePart('tool-result', {
                id: 'call-1',
                name: 'run_program',
                result: refusal,
                isFailure: true,
                providerExecuted: false,
              }),
            ],
          }),
        ]
        const successTurn: ReadonlyArray<Prompt.Message> = [
          Prompt.makeMessage('assistant', {
            content: [
              Prompt.makePart('tool-call', {
                id: 'call-1',
                name: 'run_program',
                params: { code: 'async () => ({ ok: true })' },
                providerExecuted: false,
              }),
            ],
          }),
          Prompt.makeMessage('tool', {
            content: [
              Prompt.makePart('tool-result', {
                id: 'call-1',
                name: 'run_program',
                result: { ok: true },
                isFailure: false,
                providerExecuted: false,
              }),
            ],
          }),
        ]

        const first = yield* turnCanonicalBatch(turnInput(refusalTurn))
        const second = yield* turnCanonicalBatch(turnInput(refusalTurn, 2))
        const third = yield* turnCanonicalBatch(turnInput(successTurn, 3))

        expect(
          (yield* projectRunJournal(envelopesOf([first]), RUN_ID)).consecutiveBoundaryRefusals,
        ).toBe(1)
        expect(
          (yield* projectRunJournal(envelopesOf([first, second]), RUN_ID))
            .consecutiveBoundaryRefusals,
        ).toBe(2)
        expect(
          (yield* projectRunJournal(envelopesOf([first, second, third]), RUN_ID))
            .consecutiveBoundaryRefusals,
        ).toBe(0)
      }))

    it.effect('returns a refused Tool Call only once its whole Turn has settled', () =>
      Effect.gen(function*() {
        const refusal = {
          _tag: 'CodeModeFailure',
          errorTag: 'CodeSourceError',
          boundaryRefusal: true,
          message: 'SyntaxError: Unexpected token',
        }
        const settled = (id: string, result: Schema.Json, isFailure: boolean) =>
          Prompt.makeMessage('tool', {
            content: [
              Prompt.makePart('tool-result', {
                id,
                name: 'run_program',
                result,
                isFailure,
                providerExecuted: false,
              }),
            ],
          })
        const declared = Prompt.makeMessage('assistant', {
          content: ['call-1', 'call-2'].map((id) =>
            Prompt.makePart('tool-call', {
              id,
              name: 'run_program',
              params: { code: id },
              providerExecuted: false,
            })
          ),
        })
        const chargedAfter = Effect.fnUntraced(function*(messages: ReadonlyArray<Prompt.Message>) {
          const batch = yield* turnCanonicalBatch(turnInput(messages))

          return (yield* projectRunJournal(envelopesOf([batch]), RUN_ID)).policyUsage.toolCalls
        })
        const refused = settled('call-1', refusal, true)

        expect(yield* chargedAfter([declared, refused])).toBe(2)
        expect(yield* chargedAfter([declared, refused, settled('call-2', { ok: true }, false)])).toBe(1)
      }))

    it.effect(
      'journals native provider results after the engine freezes snapshot array prototypes',
      () =>
        Effect.gen(function*() {
          const action = {
            type: 'search',
            queries: ['Tahoe private hot tub'],
            sources: [{ type: 'url', url: 'https://www.tahoegetaways.com/' }],
          }

          const actionSchema = Schema.Struct({
            type: Schema.Literal('search'),
            queries: Schema.Array(Schema.String),
            sources: Schema.Array(
              Schema.Struct({ type: Schema.Literal('url'), url: Schema.String }),
            ),
          })

          const search = Tool.providerDefined({
            id: 'test.web_search',
            customName: 'HostedSearch',
            providerName: 'web_search',
            parameters: Schema.Struct({ action: actionSchema }),
            success: Schema.Struct({ action: actionSchema, status: Schema.String }),
          })(undefined)

          const definition = Agent.make('journal-provider-search', {
            input: Schema.String,
            output: Schema.String,
            instructions: 'Search once and answer as JSON.',
            toolkit: Toolkit.make(search),
            policy: { maxTurns: 1, maxToolCalls: 1, maxDuration: '30 seconds', toolConcurrency: 1 },
          })

          const parts: ReadonlyArray<Response.StreamPartEncoded> = [
            {
              type: 'tool-call',
              id: 'search-1',
              name: 'HostedSearch',
              params: { action },
              providerExecuted: true,
            },
            {
              type: 'tool-result',
              id: 'search-1',
              name: 'HostedSearch',
              result: { action, status: 'completed' },
              providerExecuted: true,
              isFailure: false,
            },
            { type: 'text-start', id: 'answer' },
            { type: 'text-delta', id: 'answer', delta: '"Found a listing."' },
            { type: 'text-end', id: 'answer' },
            { type: 'finish', reason: 'stop', usage: { inputTokens: {}, outputTokens: {} } },
          ]

          const model = Model.make(
            'scripted',
            'journal-search',
            Layer.effect(
              LanguageModel.LanguageModel,
              LanguageModel.make({
                generateText: () => Effect.succeed([]),
                streamText: () => Stream.fromIterable(parts),
              }),
            ),
          )

          const retained = yield* Ref.make(Prompt.empty)

          yield* AgentRuntime.run(Agent.withModel(definition, model), 'Find a listing', {
            onHistory: (history) => Ref.set(retained, history),
          }).pipe(Effect.provide([ThreadHistory.layer]))
          const history = yield* Ref.get(retained)

          const providerResult = history.content.flatMap((message) =>
            message.role === 'assistant'
              ? message.content.filter((part) => part.type === 'tool-result')
              : []
          )[0]

          if (providerResult === undefined) {
            return yield* Effect.die('Expected the staged provider result')
          }

          const frozen = yield* Schema.decodeUnknownEffect(
            Schema.Struct({
              action: Schema.Struct({ queries: Schema.Unknown, sources: Schema.Unknown }),
            }),
          )(providerResult.result).pipe(Effect.orDie)

          for (const array of [frozen.action.queries, frozen.action.sources]) {
            expect(Array.isArray(array)).toBe(true)
            expect(Object.getPrototypeOf(array)).toBeNull()
            expect(Object.isFrozen(array)).toBe(true)
          }
          const batch = yield* turnResponseBatch(turnInput(history.content))

          const projected = yield* projectRunJournal(envelopesOf([batch]), RUN_ID)

          const encoded = yield* Schema.encodeEffect(Prompt.Prompt)(projected.prompt).pipe(
            Effect.orDie,
          )

          expect(JSON.stringify(encoded)).toContain('https://www.tahoegetaways.com/')
          expect(JSON.stringify(encoded)).toContain('Tahoe private hot tub')
          const replayed = yield* Ref.make(false)

          const replayModel = Model.make(
            'scripted',
            'journal-search-replay',
            Layer.effect(
              LanguageModel.LanguageModel,
              LanguageModel.make({
                generateText: () => Effect.succeed([]),
                streamText: (request) =>
                  Stream.unwrap(
                    Effect.gen(function*() {
                      const result = request.prompt.content.flatMap((message) =>
                        message.role === 'assistant'
                          ? message.content.filter((part) => part.type === 'tool-result')
                          : []
                      )[0]

                      expect(result).toMatchObject({
                        providerExecuted: true,
                        result: { action, status: 'completed' },
                      })
                      yield* Ref.set(replayed, true)

                      return Stream.fromIterable(
                        parts.filter(
                          (part) => part.type !== 'tool-call' && part.type !== 'tool-result',
                        ),
                      )
                    }),
                  ),
              }),
            ),
          )

          yield* AgentRuntime.run(
            Agent.withModel(definition, replayModel),
            'Use the previous search',
            {
              history: projected.prompt,
            },
          ).pipe(Effect.provide([ThreadHistory.layer]))
          expect(yield* Ref.get(replayed)).toBe(true)
        }),
    )

    // A committed declaration can outlive its attempt without a canonical execution outcome.
    it.effect(
      'preserves uncertain historical declarations without granting the current Run replay',
      () =>
        Effect.gen(function*() {
          const response = yield* turnResponseBatch(turnInput(toolTurnAppended))
          const record = response.records[0]!

          if (record.payload._tag !== 'ModelResponseRecorded') {
            return yield* Effect.die('Expected a model response')
          }

          const operations = [CALL_ONE, CALL_TWO].map((toolCallId, index) =>
            ToolOperation.make({
              toolCallId,
              toolName: index === 0 ? 'book_flight' : 'book_lodging',
              executionClass: 'uncertain',
              executionKind: 'ordinary',
              replay: Digest.make('f'.repeat(64)),
            })
          )

          const records = [
            envelopeAt(
              1,
              RecordEnvelope.make({
                ...record,
                payload: ModelResponseRecorded.make({
                  ...record.payload,
                  toolOperations: operations,
                }),
              }),
            ),
          ]

          const later = yield* projectRunJournal(records, LATER_RUN_ID)

          expect(toolResults(later.prompt)).toEqual([
            expect.objectContaining({ _tag: 'ToolOutcomeUnknown' }),
            expect.objectContaining({ _tag: 'ToolOutcomeUnknown' }),
          ])
          const recovering = yield* projectRunJournal(records, RUN_ID)

          expect(toolResults(recovering.prompt)).toEqual([])
          expect(records.some(({ record }) => record.payload._tag === 'ToolCallSettled')).toBe(
            false,
          )

          const unknown = envelopeAt(
            3,
            RecordEnvelope.make({
              ...record,
              recordId: toolCallUnknownRecordId(RUN_ID, 1, CALL_ONE),
              payload: ToolCallUnknown.make({
                runId: RUN_ID,
                turn: 1,
                toolCallId: CALL_ONE,
                toolName: 'book_flight',
                reason: 'The external outcome was not recorded',
              }),
            }),
          )

          const uncertain = yield* projectRunJournal([...records, unknown], LATER_RUN_ID)

          expect(toolResults(uncertain.prompt)[0]).toMatchObject({ _tag: 'ToolOutcomeUnknown' })

          const readonly = yield* projectRunJournal(
            [
              envelopeAt(
                1,
                RecordEnvelope.make({
                  ...record,
                  payload: ModelResponseRecorded.make({
                    ...record.payload,
                    toolOperations: operations.map((operation) =>
                      ToolOperation.make({
                        ...operation,
                        executionClass: 'readonly',
                      })
                    ),
                  }),
                }),
              ),
            ],
            LATER_RUN_ID,
          )

          expect(toolResults(readonly.prompt)).toEqual([
            expect.objectContaining({ _tag: 'ToolOutcomeUnknown' }),
            expect.objectContaining({ _tag: 'ToolOutcomeUnknown' }),
          ])
        }),
    )

    it.effect('replaces unknown history beside its original call after another Run completes', () =>
      Effect.gen(function*() {
        const original = yield* turnCanonicalBatch(turnInput(toolTurnAppended))

        const later = yield* turnCanonicalBatch(
          turnInput(
            [
              Prompt.makeMessage('user', {
                content: [Prompt.makePart('text', { text: 'Answer while I wait.' })],
              }),
              ...completionTurnAppended,
            ],
            1,
            LATER_RUN_ID,
          ),
        )

        const prefix = [original.records[0]!, original.records[1]!, ...later.records].map(
          (record, index) => envelopeAt(index + 1, record),
        )

        const pending = yield* projectRunJournal(prefix, RUN_NONE_ID)

        expect(toolResults(pending.prompt)).toEqual([
          { bookingRef: 'flight-42' },
          expect.objectContaining({ _tag: 'ToolOutcomeUnknown' }),
          { messageId: 'message-42' },
        ])

        const resolved = yield* projectRunJournal(
          [...prefix, envelopeAt(prefix.length + 1, original.records[2]!)],
          RUN_NONE_ID,
        )

        expect(resolved.prompt.content.map((message) => message.role)).toEqual([
          'user',
          'assistant',
          'tool',
          'user',
          'assistant',
          'tool',
        ])
        expect(
          resolved.prompt.content
            .filter((message) => message.role === 'tool')
            .map((message) =>
              message.content
                .filter((part) => part.type === 'tool-result')
                .map((part) => [part.id, part.result])
            ),
        ).toEqual([
          [
            ['call-1', { bookingRef: 'flight-42' }],
            ['call-2', { bookingRef: 'lodging-7' }],
          ],
          [['call-1', { messageId: 'message-42' }]],
        ])
        expect(toolResults(pending.prompt)[1]).toMatchObject({ _tag: 'ToolOutcomeUnknown' })

        const resumedLater = yield* projectRunJournal(
          [...prefix, envelopeAt(prefix.length + 1, original.records[2]!)],
          LATER_RUN_ID,
        )

        expect(toolResults(resumedLater.prompt)).toEqual(toolResults(resolved.prompt))
        expect(
          prefix.filter(({ record }) => record.payload._tag === 'ToolCallSettled'),
        ).toHaveLength(2)
      }))

    it.effect('does not reserve the real run:none identity for canonical prompt projection', () =>
      Effect.gen(function*() {
        expect(RUN_NONE_ID).toBe('run:none')
        const response = yield* turnResponseBatch(turnInput(toolTurnAppended, 1, RUN_NONE_ID))
        const records = envelopesOf([response])

        const recovering = yield* projectRunJournal(records, RUN_NONE_ID)

        expect(recovering.prompt.content.map((message) => message.role)).toEqual([
          'system',
          'user',
          'assistant',
        ])

        const canonicalPrompt = yield* promptFromCanonicalRecords(records)

        expect(canonicalPrompt.content.map((message) => message.role)).toEqual([
          'user',
          'assistant',
          'tool',
        ])
      }))

    it.effect('matches Tool settlements by Run, Turn, and call identity', () =>
      Effect.gen(function*() {
        const firstTurn: ReadonlyArray<Prompt.Message> = [
          Prompt.makeMessage('system', { content: 'Answer as JSON.' }),
          Prompt.makeMessage('user', {
            content: [Prompt.makePart('text', { text: '{"question":"book twice?"}' })],
          }),
          Prompt.makeMessage('assistant', {
            content: [
              Prompt.makePart('tool-call', {
                id: CALL_ONE,
                name: 'book_flight',
                params: { destination: 'Kyoto' },
                providerExecuted: false,
              }),
            ],
          }),
          Prompt.makeMessage('tool', {
            content: [
              Prompt.makePart('tool-result', {
                id: CALL_ONE,
                name: 'book_flight',
                result: { bookingRef: 'flight-42' },
                isFailure: false,
                providerExecuted: false,
              }),
            ],
          }),
        ]

        const secondTurn: ReadonlyArray<Prompt.Message> = [
          Prompt.makeMessage('assistant', {
            content: [
              Prompt.makePart('tool-call', {
                id: CALL_ONE,
                name: 'book_flight',
                params: { destination: 'Osaka' },
                providerExecuted: false,
              }),
            ],
          }),
        ]

        const firstResponse = yield* turnResponseBatch(turnInput(firstTurn))
        const firstResults = yield* turnResultsBatch(turnInput(firstTurn))
        const secondResponse = yield* turnResponseBatch(turnInput(secondTurn, 2))
        const records = envelopesOf([firstResponse, firstResults, secondResponse])

        const recovering = yield* projectRunJournal(records, RUN_ID)

        expect(recovering.prompt.content.map((message) => message.role)).toEqual([
          'system',
          'user',
          'assistant',
          'tool',
          'assistant',
        ])

        const later = yield* projectRunJournal(records, LATER_RUN_ID)

        expect(later.prompt.content.map((message) => message.role)).toEqual([
          'user',
          'assistant',
          'tool',
          'assistant',
          'tool',
        ])
        expect(later.prompt.content.filter((message) => message.role === 'assistant')).toHaveLength(
          2,
        )
        expect(
          later.prompt.content.flatMap((message) =>
            message.role === 'tool'
              ? message.content.filter((part) => part.type === 'tool-result').map((part) => part.id)
              : []
          ),
        ).toEqual([CALL_ONE, CALL_ONE])
      }))
  })
})

describe('engine compaction records and projection (RUN-026)', () => {
  const messageText = (message: Prompt.Message): string =>
    typeof message.content === 'string'
      ? message.content
      : message.content
        .map((part) => ('text' in part && typeof part.text === 'string' ? part.text : ''))
        .join('')

  const promptText = (prompt: Prompt.Prompt): string => prompt.content.map(messageText).join('\n')

  interface CompactionOverrides {
    readonly kind?: 'clear-tool-results' | 'summarize' | 'rollover'
    readonly coversThrough?: number
    readonly summary?: string | undefined
    readonly handoff?: string | undefined
    readonly runId?: string
    readonly turn?: number
  }

  const compactionPayload = (
    overrides: CompactionOverrides,
  ): (typeof RecordEnvelope.Encoded)['payload'] => {
    const summary = 'summary' in overrides ? overrides.summary : 'Goal: book the Kyoto trip'

    return {
      _tag: 'CompactionCreated',
      runId: overrides.runId ?? `${LATER_RUN_ID}`,
      turn: overrides.turn ?? 1,
      kind: overrides.kind ?? 'summarize',
      coversThrough: overrides.coversThrough ?? 3,
      // `optionalKey` fields must be ABSENT, not undefined.
      ...(summary === undefined ? {} : { summary }),
      ...(overrides.handoff === undefined ? {} : { handoff: overrides.handoff }),
    }
  }

  /** Second Turn of the owning Run: one more assistant declaration + result. */
  const secondToolTurn: ReadonlyArray<Prompt.Message> = [
    Prompt.makeMessage('assistant', {
      content: [
        Prompt.makePart('tool-call', {
          id: 'call-2',
          name: 'book_lodging',
          params: { nights: 3 },
          providerExecuted: false,
        }),
      ],
    }),
    Prompt.makeMessage('tool', {
      content: [
        Prompt.makePart('tool-result', {
          id: 'call-2',
          name: 'book_lodging',
          result: { bookingRef: 'lodging-7' },
          isFailure: false,
          providerExecuted: false,
        }),
      ],
    }),
  ]

  layer(NodeCrypto.layer)((it) => {
    // Independent Runs can both resume, so neither continuation nor compaction may absorb the other:
    // https://github.com/yielded-dev/agent/commit/8fc53ad9eb6b110ca6faaaebbb6dbba08e3c292f
    it.effect('preserves both interleaved Run contexts and their complete Thread history', () =>
      Effect.gen(function*() {
        const first = yield* turnCanonicalBatch({
          ...turnInput(toolTurnAppended),
          runScopedPrefixLength: 2,
        })

        const next = yield* turnCanonicalBatch(
          turnInput(
            [
              Prompt.makeMessage('user', {
                content: [Prompt.makePart('text', { text: 'Answer while I wait.' })],
              }),
              ...completionTurnAppended,
            ],
            1,
            LATER_RUN_ID,
          ),
        )

        const continuation = yield* turnCanonicalBatch(turnInput(finalTurnAppended, 2))

        for (const settled of [true, false]) {
          const original = [
            ...first.records,
            ...(settled ? next.records : next.records.slice(0, 1)),
          ].map((record, index) => envelopeAt(index + 1, record))

          const before = yield* projectRunJournal(original, LATER_RUN_ID)

          const interleaved = [
            ...original,
            ...continuation.records.map((record, index) => envelopeAt(original.length + index + 1, record)),
          ]

          expect(yield* projectRunJournal(interleaved, LATER_RUN_ID)).toEqual(before)
          expect(
            textOfPrompt((yield* projectRunJournal(interleaved, RUN_ID)).prompt),
          ).not.toContain('Answer while I wait.')
          for (const kind of ['rollover', 'clear-tool-results'] as const) {
            const records = [
              ...interleaved,
              envelopeAt(
                interleaved.length + 1,
                auditRecord(
                  `interleaved-${kind}`,
                  compactionPayload({
                    kind,
                    runId: RUN_ID,
                    turn: 3,
                    coversThrough: interleaved.length,
                    summary: undefined,
                    handoff: 'The original trip is booked.',
                  }),
                ),
              ),
            ]

            expect(yield* projectRunJournal(records, LATER_RUN_ID)).toEqual(before)
            const lengths: Array<number> = []

            const complete = (yield* projectRunJournalStream(
              Stream.fromIterable(records),
              undefined,
              ({ promptLength }) => lengths.push(promptLength),
            )).prompt

            expect(textOfPrompt(complete)).toContain('Answer while I wait.')
            expect(toolResults(complete)).toContainEqual(
              settled
                ? { messageId: 'message-42' }
                : expect.objectContaining({ _tag: 'ToolOutcomeUnknown' }),
            )
            expect(lengths.at(-1)).toBe(complete.content.length)
            if (kind === 'rollover') {
              expect((yield* projectRunJournal(records, RUN_ID)).contextWindowId).toBe(
                contextWindowId(RUN_ID, 3),
              )
            }
          }
        }
      }))

    // The same interleaving must retain each independently compacted context:
    // https://github.com/yielded-dev/agent/commit/8fc53ad9eb6b110ca6faaaebbb6dbba08e3c292f
    it.effect('does not restore retired exchanges when independent Runs both compact', () =>
      Effect.gen(function*() {
        const first = yield* turnCanonicalBatch(turnInput(toolTurnAppended))
        const next = yield* turnCanonicalBatch(turnInput(completionTurnAppended, 1, LATER_RUN_ID))
        const continuation = yield* turnCanonicalBatch(turnInput(finalTurnAppended, 2))

        for (const kind of ['clear-tool-results', 'rollover'] as const) {
          const records = envelopesOf([first, next])

          records.push(
            envelopeAt(
              records.length + 1,
              auditRecord(
                'second-run-compaction',
                compactionPayload({
                  kind,
                  runId: LATER_RUN_ID,
                  turn: 2,
                  coversThrough: records.length,
                  summary: undefined,
                  handoff: 'The correction is recorded.',
                }),
              ),
            ),
          )
          for (const record of continuation.records) {
            records.push(envelopeAt(records.length + 1, record))
          }
          records.push(
            envelopeAt(
              records.length + 1,
              auditRecord(
                'first-run-compaction',
                compactionPayload({
                  kind,
                  runId: RUN_ID,
                  turn: 3,
                  coversThrough: records.length,
                  summary: undefined,
                  handoff: 'The original trip is booked.',
                }),
              ),
            ),
          )
          const projected = yield* projectRunJournal(records, RUN_NONE_ID)
          const history = yield* promptFromCanonicalRecords(records)

          expect(projected.prompt).toEqual(history)
          if (kind === 'clear-tool-results') {
            expect(toolResults(history)).toEqual([
              '[tool result cleared by compaction]',
              '[tool result cleared by compaction]',
              '[tool result cleared by compaction]',
            ])
          } else {
            expect(toolResults(history)).toEqual([])
            expect(textOfPrompt(history)).toContain('The correction is recorded.')
            expect(textOfPrompt(history)).toContain('The original trip is booked.')
            expect(textOfPrompt(history)).not.toContain('"answer":"Booked."')
          }
          records.push(
            envelopeAt(
              records.length + 1,
              auditRecord(
                'combined-summary',
                compactionPayload({
                  kind: 'summarize',
                  runId: RUN_NONE_ID,
                  coversThrough: records.length,
                  summary: 'Both requests are complete.',
                }),
              ),
            ),
          )
          const combined = yield* promptFromCanonicalRecords(records)

          expect(combined.content).toHaveLength(1)
          expect(textOfPrompt(combined)).toContain('Both requests are complete.')
          expect(toolResults(combined)).toEqual([])
        }
      }))

    for (const kind of ['rollover', 'clear-tool-results'] as const) {
      it.effect(
        `${kind} cannot cover an incomplete Tool batch even when its available results are below the cutoff`,
        () =>
          Effect.gen(function*() {
            const batch = yield* turnCanonicalBatch({
              ...turnInput(toolTurnAppended),
              runScopedPrefixLength: 2,
            })

            const records = envelopesOf([batch]).slice(0, 2)

            const rollover = envelopeAt(
              3,
              auditRecord(
                'incomplete-rollover',
                compactionPayload({
                  kind,
                  runId: RUN_ID,
                  turn: 2,
                  summary: undefined,
                  coversThrough: 2,
                  handoff: 'Uncommitted handoff',
                }),
              ),
            )

            const projection = yield* projectRunJournal([...records, rollover], RUN_ID)

            expect(projection.contextWindowId).toBeUndefined()
            expect(promptText(projection.prompt)).not.toContain('Uncommitted handoff')
            expect(projection.prompt.content.slice(0, 2)).toEqual(toolTurnAppended.slice(0, 2))
            expect(toolResults(projection.prompt)).toEqual([{ bookingRef: 'flight-42' }])

            const metadata = makeJournalMetadata(RUN_ID)

            for (const record of [...records, rollover]) metadata.add(record)

            const source = Stream.fromIterable([...records, rollover])

            const prepared = yield* projectRunJournalStream(
              source,
              RUN_ID,
              undefined,
              undefined,
              metadata.finish(),
            )

            expect(prepared).toEqual(projection)
          }),
      )
    }

    // Regression: https://github.com/yielded-dev/agent/commit/afcdd64bbdd23c9985902a0192d8e2ed3a48c295
    // Saved ranges must retain the facts that keep compaction validation stable.
    const inputAt = (sequence: number, runId: typeof RUN_ID) =>
      envelopeAt(
        sequence,
        auditRecord(`range-input-${sequence}`, {
          _tag: 'UserInputRecorded',
          runId,
          kind: 'user',
          input: `Input ${sequence}`,
        }),
      )

    const projectSavedRange = Effect.fnUntraced(function*(
      history: ReadonlyArray<CanonicalRecordEnvelope>,
    ) {
      const owner = runIdForSubmission(SubmissionId.make('saved-range-owner'))
      const records = [...history, inputAt(history.length + 1, owner)]
      const evidence = new Set<number>()

      const fresh = yield* projectRunJournalStream(
        Stream.fromIterable(records),
        owner,
        undefined,
        undefined,
        undefined,
        (entry) => evidence.add(entry.sequence),
      )

      const recovered = yield* projectRunJournal(
        records.filter(
          (entry) => entry.sequence >= fresh.historyFrom || evidence.has(entry.sequence),
        ),
        owner,
      )

      return { fresh, recovered }
    })

    it.effect('preserves ignored rollovers across saved-range reconstruction', () =>
      Effect.gen(function*() {
        const declaration = yield* turnResponseBatch(turnInput(toolTurnAppended))

        const { fresh, recovered } = yield* projectSavedRange([
          inputAt(1, RUN_ID),
          envelopeAt(2, declaration.records[0]!),
          inputAt(3, LATER_RUN_ID),
          envelopeAt(
            4,
            auditRecord(
              'ignored-rollover',
              compactionPayload({
                kind: 'rollover',
                runId: LATER_RUN_ID,
                coversThrough: 2,
                summary: undefined,
                handoff: 'This incomplete batch cannot be rolled over.',
              }),
            ),
          ),
          inputAt(5, RUN_NONE_ID),
          envelopeAt(
            6,
            auditRecord(
              'covering-summary',
              compactionPayload({
                runId: RUN_NONE_ID,
                coversThrough: 2,
                summary: 'The trip still has an unresolved booking.',
              }),
            ),
          ),
        ])

        expect(fresh.contextWindowId).toBeUndefined()
        expect(promptText(fresh.prompt)).toContain('The trip still has an unresolved booking.')
        expect(recovered.contextWindowId).toBeUndefined()
        expect(recovered.prompt).toEqual(fresh.prompt)
      }))

    it.effect('preserves complete Tool coverage across saved-range reconstruction', () =>
      Effect.gen(function*() {
        const batch = yield* turnCanonicalBatch(turnInput(toolTurnAppended))

        const { fresh, recovered } = yield* projectSavedRange([
          inputAt(1, RUN_ID),
          envelopeAt(2, batch.records[0]!),
          envelopeAt(3, batch.records[1]!),
          inputAt(4, LATER_RUN_ID),
          envelopeAt(
            5,
            auditRecord(
              'partial-summary',
              compactionPayload({
                runId: LATER_RUN_ID,
                coversThrough: 3,
                summary: 'The first booking completed; the second is pending.',
              }),
            ),
          ),
          envelopeAt(6, batch.records[2]!),
          inputAt(7, RUN_NONE_ID),
          envelopeAt(
            8,
            auditRecord(
              'completed-clearing',
              compactionPayload({
                kind: 'clear-tool-results',
                runId: RUN_NONE_ID,
                coversThrough: 6,
                summary: undefined,
              }),
            ),
          ),
        ])

        expect(fresh.contextWindowId).toBeUndefined()
        expect(toolResults(fresh.prompt)).toEqual([CLEARED_TOOL_RESULT])
        expect(toolResults(recovered.prompt)).toEqual([CLEARED_TOOL_RESULT])
        expect(recovered.prompt).toEqual(fresh.prompt)
      }))

    it.effect.each(['before', 'after', 'current', 'response-after-terminal'] as const)(
      'compacts invisible incomplete prior batches only after their canonical termination: %s',
      (position) =>
        Effect.gen(function*() {
          const batch = yield* turnCanonicalBatch(
            turnInput(toolTurnAppended, 1, RUN_ID, { inputTokens: 100, outputTokens: 10 }),
          )

          const incomplete = envelopesOf([batch]).slice(0, 2)

          const next = yield* turnCanonicalBatch(
            turnInput(secondToolTurn, 1, LATER_RUN_ID, { inputTokens: 200, outputTokens: 20 }),
          )

          const postTerminalResponse = yield* turnResponseBatch(
            turnInput(secondToolTurn, 2, RUN_ID, { inputTokens: 300, outputTokens: 30 }),
          )

          const records = [...incomplete]
          const owner = position === 'current' ? RUN_ID : LATER_RUN_ID

          const terminalRecord = auditRecord('terminal-RunFailed', {
            _tag: 'RunFailed',
            runId: RUN_ID,
            failure: { message: 'failed' },
          })

          if (
            position === 'before' ||
            position === 'current' ||
            position === 'response-after-terminal'
          ) {
            records.push(envelopeAt(records.length + 1, terminalRecord))
          }
          if (position === 'response-after-terminal') {
            for (const record of postTerminalResponse.records) {
              records.push(envelopeAt(records.length + 1, record))
            }
          }
          for (const record of next.records) records.push(envelopeAt(records.length + 1, record))
          const baseline = yield* projectRunJournal(records, owner)

          expect(baseline.usage).toMatchObject(
            position === 'current'
              ? { inputTokens: 100, outputTokens: 10 }
              : { inputTokens: 200, outputTokens: 20 },
          )
          const through = records.length

          records.push(
            envelopeAt(
              records.length + 1,
              auditRecord(
                'terminal-prefix-compaction',
                compactionPayload({
                  kind: 'rollover',
                  runId: owner,
                  turn: 2,
                  summary: undefined,
                  coversThrough: through,
                  handoff: 'Retained handoff',
                }),
              ),
            ),
          )
          if (position === 'after') records.push(envelopeAt(records.length + 1, terminalRecord))
          const replay = yield* projectRunJournal(records, owner)

          if (position === 'before') {
            expect(replay.contextWindowId).toBe(contextWindowId(owner, 2))
            expect(replay.prompt.content).toEqual([
              contextWindowMessage(contextWindowId(owner, 2), 'Retained handoff'),
            ])
            for (const projectionOwner of [RUN_ID, undefined]) {
              const otherBaseline = yield* projectRunJournalStream(
                Stream.fromIterable(records.slice(0, through)),
                projectionOwner,
              )

              const otherView = yield* projectRunJournalStream(
                Stream.fromIterable(records),
                projectionOwner,
              )

              expect(otherView.usage).toEqual(otherBaseline.usage)
              expect(otherView.policyUsage).toEqual(otherBaseline.policyUsage)
              if (projectionOwner === RUN_ID) {
                // A later independent Run cannot rewrite this Run's resume context:
                // https://github.com/yielded-dev/agent/commit/8fc53ad9eb6b110ca6faaaebbb6dbba08e3c292f
                expect(otherView).toEqual(otherBaseline)
                expect(otherBaseline.usage).toMatchObject({
                  inputTokens: 100,
                  outputTokens: 10,
                })
              } else {
                expect(otherView.contextWindowId).toBe(contextWindowId(owner, 2))
              }
            }
          } else {
            expect(replay.prompt).toEqual(baseline.prompt)
            expect(replay.contextWindowId).toBeUndefined()
          }
          expect(replay.usage).toEqual(baseline.usage)
          expect(replay.policyUsage).toEqual(baseline.policyUsage)
          expect(records.slice(0, incomplete.length)).toEqual(incomplete)
        }),
    )

    it.effect('streams a validated summary and retains original history for split coverage', () =>
      Effect.gen(function*() {
        const turn = yield* turnCanonicalBatch(turnInput(toolTurnAppended))

        const records = envelopesOf([turn])

        const summarize = envelopeAt(
          records.length + 1,
          auditRecord('stream-summary', compactionPayload({ coversThrough: 3 })),
        )

        const source = Stream.fromIterable([...records, summarize])

        const projected = yield* projectRunJournalStream(source, LATER_RUN_ID)

        expect(promptText(projected.prompt)).toContain('Goal: book the Kyoto trip')
        expect(toolResults(projected.prompt)).toEqual([])

        const split = envelopeAt(
          records.length + 1,
          auditRecord('stream-split', compactionPayload({ coversThrough: 1 })),
        )

        const unsummarized = yield* projectRunJournalStream(
          Stream.fromIterable([...records, split]),
          LATER_RUN_ID,
        )

        const baseline = yield* projectRunJournalStream(Stream.fromIterable(records), LATER_RUN_ID)

        expect(unsummarized).toEqual(baseline)
        expect(promptText(unsummarized.prompt)).not.toContain('Goal: book the Kyoto trip')
        expect(toolResults(unsummarized.prompt)).toHaveLength(2)
      }))

    it.effect.each(['summarize', 'clear-tool-results', 'rollover'] as const)(
      'keeps %s captured compaction stable when a retired Tool result arrives',
      (kind) =>
        Effect.gen(function*() {
          const batch = yield* turnCanonicalBatch(turnInput(toolTurnAppended))
          const records = envelopesOf([batch]).slice(0, 2)

          records.push(
            envelopeAt(
              records.length + 1,
              auditRecord('captured-terminal', {
                _tag: 'RunFailed',
                runId: RUN_ID,
                failure: { message: 'Outcome unknown' },
              }),
            ),
          )

          const replacement = envelopeAt(
            records.length + 1,
            auditRecord(
              'captured-summary',
              compactionPayload({
                kind,
                coversThrough: records.length,
                ...(kind === 'summarize' ? {} : { summary: undefined }),
              }),
            ),
          )

          const prefix = [...records, replacement]
          const metadata = makeJournalMetadata(LATER_RUN_ID)

          for (const record of prefix) metadata.add(record)
          const captured = metadata.finish()
          const settled = envelopesOf([batch])[2]

          if (settled === undefined) return yield* Effect.die('Expected a settled Tool fixture')

          // KOM-416: committed coverage stays stable; newer history pairs factual late results.
          const late = envelopeAt(prefix.length + 1, settled.record)

          const newerMetadata = makeJournalMetadata(LATER_RUN_ID)

          for (const record of [...prefix, late]) newerMetadata.add(record)

          const projected = yield* projectRunJournalStream(
            Stream.fromIterable(prefix),
            LATER_RUN_ID,
            undefined,
            undefined,
            captured,
          )

          if (kind === 'summarize') {
            expect(promptText(projected.prompt)).toContain('Goal: book the Kyoto trip')
          }
          if (kind === 'rollover') {
            expect(projected.contextWindowId).toBe(contextWindowId(LATER_RUN_ID, 1))
          }
          if (kind !== 'clear-tool-results') expect(toolResults(projected.prompt)).toEqual([])
          expect(projected).toEqual(yield* projectRunJournal(prefix, LATER_RUN_ID))

          const newer = yield* projectRunJournalStream(
            Stream.fromIterable([...prefix, late]),
            LATER_RUN_ID,
            undefined,
            undefined,
            newerMetadata.finish(),
          )

          if (kind === 'summarize') {
            expect(promptText(newer.prompt)).toContain('Goal: book the Kyoto trip')
            expect(toolResults(newer.prompt)).toEqual([{ bookingRef: 'lodging-7' }])
            const pair = newer.prompt.content.slice(-2)

            expect(pair[0]).toEqual(
              Prompt.makeMessage('assistant', {
                content: [
                  Prompt.makePart('tool-call', {
                    id: 'call-2',
                    name: 'book_lodging',
                    params: { nights: 3 },
                    providerExecuted: false,
                  }),
                ],
              }),
            )
            expect(pair[1]?.role).toBe('tool')
          } else if (kind === 'rollover') {
            expect(newer.prompt).toEqual(projected.prompt)
            expect(newer.contextWindowId).toBe(projected.contextWindowId)
          } else {
            expect(toolResults(newer.prompt)).toEqual([CLEARED_TOOL_RESULT, CLEARED_TOOL_RESULT])
          }
          expect(newer).toEqual(yield* projectRunJournal([...prefix, late], LATER_RUN_ID))
        }),
    )
  })
})

layer(NodeCrypto.layer)('Tool exposure journal', (it) => {
  it.effect(
    'retains last declared replacement across partial settles, compaction, and checkpoints',
    () =>
      Effect.gen(function*() {
        const initial = Selection.make({ toolNames: ['initial'] })
        const expected = Selection.make({ toolNames: ['last'] })
        const facts = turnInput(toolTurnAppended)

        const response = yield* turnResponseBatch({
          ...facts,
          toolExposure: Snapshot.make({
            exposedToolNames: ['book_flight', 'book_lodging'],
            selection: initial,
          }),
        })

        const results = yield* turnResultsBatch({
          ...facts,
          toolResults: facts.toolResults.map((result) => ({
            ...result,
            toolSelection: result.toolCallId === CALL_ONE ? Selection.make({ toolNames: ['first'] }) : expected,
          })),
        })

        const first = results.records[0]!
        const second = results.records[1]!
        const declaration = envelopeAt(1, response.records[0]!)
        const partial = [declaration, envelopeAt(2, second)]

        expect((yield* projectRunJournal(partial, RUN_ID)).toolSelection).toEqual(initial)
        const records = [...partial, envelopeAt(3, first)]
        const projected = yield* projectRunJournal(records, RUN_ID)

        expect(projected.toolSelection).toEqual(expected)
        expect((yield* projectRunJournal(records, LATER_RUN_ID)).toolSelection).toBeUndefined()

        const compacted = envelopeAt(
          4,
          auditRecord('exposure-rollover', {
            _tag: 'CompactionCreated',
            runId: RUN_ID,
            turn: 2,
            kind: 'rollover',
            coversThrough: 3,
            handoff: 'Continue.',
          }),
        )

        expect((yield* projectRunJournal([...records, compacted], RUN_ID)).toolSelection).toEqual(
          expected,
        )

        const hostReplacement = yield* turnCanonicalBatch({
          ...turnInput(finalTurnAppended),
          turn: 2,
          turnId: turnIdForRun(RUN_ID, 2),
          toolExposure: Snapshot.make({
            exposedToolNames: [],
            selection: Selection.make({ toolNames: [] }),
          }),
        })

        expect(
          (yield* projectRunJournal(
            [...records, envelopeAt(4, hostReplacement.records[0]!)],
            RUN_ID,
          )).toolSelection?.toolNames,
        ).toEqual([])
      }),
  )
})

const decodeValue = <A, I>(schema: Schema.Codec<A, I>, input: I): A =>
  Option.getOrThrow(Schema.decodeOption(schema)(input))

const AGUI_RUN_ID = decodeValue(RunId, 'run-agui')
const AGUI_SETTLEMENT_ID = decodeValue(SettlementId, 'settlement-agui')
const AGUI_RECEIPT_ID = decodeValue(ReceiptId, 'receipt-agui')

const resultField = (result: Schema.Json | undefined) => result === undefined ? {} : { result }

const hostStopField = (hostStop: Schema.Json | undefined) => hostStop === undefined ? {} : { hostStop }

const hostFailureField = (hostFailure: Schema.Json | undefined) => hostFailure === undefined ? {} : { hostFailure }

interface SettlementOptions {
  readonly result?: Schema.Json
  readonly hostStop?: Schema.Json
  readonly hostFailure?: Schema.Json
}

const aguiSettlement = (
  outcome: 'completed' | 'failed' | 'aborted' | 'stopped',
  options: SettlementOptions = {},
): SubmissionSettledRecord =>
  decodeValue(
    SubmissionSettledRecord,
    SubmissionSettled.make({
      submissionId: SUBMISSION_ID,
      settlementId: AGUI_SETTLEMENT_ID,
      receiptId: AGUI_RECEIPT_ID,
      outcome,
      runId: AGUI_RUN_ID,
      ...resultField(options.result),
      ...hostStopField(options.hostStop),
      ...hostFailureField(options.hostFailure),
    }),
  )

const settlementAt = (
  sequence: number,
  outcome: 'completed' | 'failed' | 'aborted' | 'stopped',
  options: SettlementOptions = {},
) =>
  envelopeAt(
    sequence,
    RecordEnvelope.make({
      recordId: decodeValue(RecordId, `record-agui-settlement-${sequence}`),
      family: 'thread',
      schemaVersion: 1,
      createdAt: CREATED_AT,
      deploymentId: DEPLOYMENT_ID,
      payload: aguiSettlement(outcome, options),
    }),
  )

const stopExtension = () => {
  const RunStop = Schema.Struct({
    _tag: Schema.Literals(['ToolStepStalled', 'CredentialRevoked', 'PlatformFault', 'SteerMissed']),
  })
  type RunStop = typeof RunStop.Type
  const copy: Readonly<Record<RunStop['_tag'], string>> = {
    ToolStepStalled: 'The tool step stopped responding.',
    CredentialRevoked: 'The connection was revoked.',
    PlatformFault: 'The platform hit a fault.',
    SteerMissed: 'The message arrived after the turn moved on.',
  }

  return {
    schema: RunStop,
    project: (value: RunStop) => ({
      code: value._tag,
      message: copy[value._tag],
      retryable: value._tag !== 'CredentialRevoked',
    }),
  }
}

const terminalEvent = (events: ReadonlyArray<DurableAgUiEvent>): DurableAgUiEvent['event'] | undefined =>
  events.at(-1)?.event

describe('durable AG-UI settlement projection', () => {
  it.effect('Should project a completed settlement as a successful run finish', () =>
    Effect.sync(() => {
      const events = projectDurableAgUi({ records: [settlementAt(2, 'completed')] })

      expect(terminalEvent(events)).toMatchObject({
        type: 'RUN_FINISHED',
        threadId: THREAD_ID,
        runId: AGUI_RUN_ID,
        outcome: { type: 'success' },
      })
    }))

  it.effect('Should take retryability from the failure diagnostic, not its tag', () =>
    Effect.sync(() => {
      const retryable = projectDurableAgUi({
        records: [
          settlementAt(2, 'failed', {
            result: { errorTag: 'AiError', message: 'The model call failed.', retryable: true },
          }),
        ],
      })
      const quota = projectDurableAgUi({
        records: [
          settlementAt(2, 'failed', {
            result: { errorTag: 'AiError', message: 'The provider quota is exhausted.', retryable: false },
          }),
        ],
      })
      const policy = projectDurableAgUi({
        records: [
          settlementAt(2, 'failed', {
            result: { errorTag: 'AgentPolicyError', message: 'The run hit its limit.' },
          }),
        ],
      })

      expect([terminalEvent(retryable), terminalEvent(quota), terminalEvent(policy)]).toEqual([
        {
          type: 'RUN_ERROR',
          message: 'The model call failed.',
          code: 'AiError',
          rawEvent: { retryable: true },
        },
        {
          type: 'RUN_ERROR',
          message: 'The provider quota is exhausted.',
          code: 'AiError',
          rawEvent: { retryable: false },
        },
        {
          type: 'RUN_ERROR',
          message: 'The run hit its limit.',
          code: 'AgentPolicyError',
          rawEvent: { retryable: false },
        },
      ])
    }))

  it.effect('Should keep an aborted settlement cancelled even with a stop extension', () =>
    Effect.sync(() => {
      const events = projectDurableAgUi(
        { records: [settlementAt(2, 'aborted')] },
        { stop: stopExtension() },
      )

      expect(terminalEvent(events)).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'cancelled' } })
    }))

  it.effect('Should leave every non-stopped settlement unchanged by the stop extension', () =>
    Effect.sync(() => {
      const records = [
        settlementAt(2, 'completed'),
        settlementAt(2, 'failed', { result: { errorTag: 'AiError', message: 'The model call failed.' } }),
        settlementAt(2, 'aborted'),
      ]
      const without = records.map((record) => projectDurableAgUi({ records: [record] }))
      const withStop = records.map((record) => projectDurableAgUi({ records: [record] }, { stop: stopExtension() }))

      expect(withStop).toEqual(without)
    }))

  it.effect('Should project a stopped settlement through the stop extension', () =>
    Effect.sync(() => {
      const events = projectDurableAgUi(
        {
          records: [
            settlementAt(2, 'stopped', { hostStop: { _tag: 'ToolStepStalled' } }),
          ],
        },
        { stop: stopExtension() },
      )

      expect(terminalEvent(events)).toEqual({
        type: 'RUN_ERROR',
        message: 'The tool step stopped responding.',
        code: 'ToolStepStalled',
        rawEvent: { retryable: true },
      })
    }))

  it.effect('Should project a non-retryable stop cause', () =>
    Effect.sync(() => {
      const events = projectDurableAgUi(
        {
          records: [
            settlementAt(2, 'stopped', { hostStop: { _tag: 'CredentialRevoked' } }),
          ],
        },
        { stop: stopExtension() },
      )

      expect(terminalEvent(events)).toEqual({
        type: 'RUN_ERROR',
        message: 'The connection was revoked.',
        code: 'CredentialRevoked',
        rawEvent: { retryable: false },
      })
    }))

  it.effect('Should project the host failure of a failed settlement through the stop extension', () =>
    Effect.sync(() => {
      const events = projectDurableAgUi(
        {
          records: [
            settlementAt(2, 'failed', {
              result: { errorTag: 'AgentRunStopped', message: 'the run stopped: ToolStepStalled' },
              hostFailure: { _tag: 'ToolStepStalled' },
            }),
          ],
        },
        { stop: stopExtension() },
      )

      expect(terminalEvent(events)).toEqual({
        type: 'RUN_ERROR',
        message: 'The tool step stopped responding.',
        code: 'ToolStepStalled',
        rawEvent: { retryable: true },
      })
    }))

  it.effect('Should keep the failure diagnostic when the host failure does not decode', () =>
    Effect.sync(() => {
      const result = { errorTag: 'AiError', message: 'The model call failed.', retryable: true }
      const events = projectDurableAgUi(
        { records: [settlementAt(2, 'failed', { result, hostFailure: { code: 'ProviderNoAnswer' } })] },
        { stop: stopExtension() },
      )

      expect(terminalEvent(events)).toEqual({
        type: 'RUN_ERROR',
        message: 'The model call failed.',
        code: 'AiError',
        rawEvent: { retryable: true },
      })
    }))

  it.effect('Should fall back to cancelled when the host stop does not decode', () =>
    Effect.sync(() => {
      const withExtension = projectDurableAgUi(
        { records: [settlementAt(2, 'stopped', { hostStop: 42 })] },
        { stop: stopExtension() },
      )
      const withoutExtension = projectDurableAgUi({
        records: [settlementAt(2, 'stopped', { hostStop: { _tag: 'PlatformFault' } })],
      })

      expect([terminalEvent(withExtension), terminalEvent(withoutExtension)]).toEqual([
        expect.objectContaining({ type: 'RUN_FINISHED', outcome: { type: 'cancelled' } }),
        expect.objectContaining({ type: 'RUN_FINISHED', outcome: { type: 'cancelled' } }),
      ])
    }))

  it.effect('Should give a late join the same events the full log gives', () =>
    Effect.sync(() => {
      const records = [
        envelopeAt(
          1,
          RecordEnvelope.make({
            recordId: decodeValue(RecordId, 'record-agui-start'),
            family: 'thread',
            schemaVersion: 1,
            createdAt: CREATED_AT,
            deploymentId: DEPLOYMENT_ID,
            payload: RunStartedRecord.make({
              runId: AGUI_RUN_ID,
              policyAccountingVersion: 1,
              maxDurationMillis: 1_000,
            }),
          }),
        ),
        settlementAt(2, 'stopped', { hostStop: { _tag: 'PlatformFault' } }),
      ]
      const full = projectDurableAgUi({ records }, { stop: stopExtension() })
      const joined = [0, 1, 2].map((from) =>
        projectDurableAgUi(
          { records, afterSequence: decodeValue(CanonicalSequence, from) },
          { stop: stopExtension() },
        )
      )

      expect(joined).toEqual([0, 1, 2].map((from) => full.filter((item) => item.sequence > from)))
    }))

  it.effect('Should stream the same events the batch projection gives', () =>
    Effect.gen(function*() {
      const records = [
        settlementAt(2, 'stopped', { hostStop: { _tag: 'SteerMissed' } }),
      ]
      const streamed = yield* Stream.fromIterable(records).pipe(
        toDurableAgUiEvents({ stop: stopExtension() }),
        Stream.runCollect,
      )

      expect([...streamed]).toEqual(projectDurableAgUi({ records }, { stop: stopExtension() }))
    }))
})

const LATER_AT = DateTime.toUtc(DateTime.makeUnsafe(5_000))

const hostRecordAt = (sequence: number, payload: RecordEnvelope['payload'], createdAt = CREATED_AT) =>
  envelopeAt(
    sequence,
    RecordEnvelope.make({
      recordId: decodeValue(RecordId, `record-agui-host-${sequence}`),
      family: 'thread',
      schemaVersion: 1,
      createdAt,
      deploymentId: DEPLOYMENT_ID,
      payload,
    }),
  )

const personInputAt = (sequence: number, kind: 'user' | 'steering' | 'follow-up', input: Schema.Json) =>
  hostRecordAt(sequence, UserInputRecorded.make({ kind, input, submissionId: SUBMISSION_ID, runId: AGUI_RUN_ID }))

const updateAt = (sequence: number, value: Schema.Json) =>
  hostRecordAt(
    sequence,
    Schema.decodeSync(AgentUpdateEmitted)({
      _tag: 'AgentUpdateEmitted',
      update: {
        schemaVersion: 1,
        agentId: 'agent-journal',
        threadId: THREAD_ID,
        runId: AGUI_RUN_ID,
        updateId: `update-${sequence}`,
        sequence: 1,
        value,
      },
      definitions: { agent: 'a'.repeat(64), model: 'b'.repeat(64), tools: 'c'.repeat(64) },
    }),
  )

const personInputExtension = () => {
  const Ask = Schema.Struct({ ask: Schema.String })
  type Ask = typeof Ask.Type

  return {
    schema: Ask,
    project: (input: Ask, context: { readonly recordId: string }) => [
      { type: 'TEXT_MESSAGE_START' as const, messageId: context.recordId, role: 'user' as const },
      { type: 'TEXT_MESSAGE_CONTENT' as const, messageId: context.recordId, delta: input.ask },
      { type: 'TEXT_MESSAGE_END' as const, messageId: context.recordId },
    ],
  }
}

const updateExtension = () => {
  const Step = Schema.Struct({ step: Schema.String })
  type Step = typeof Step.Type

  return {
    schema: Step,
    project: (update: Step, context: { readonly updateId: string }) => [
      {
        type: 'ACTIVITY_SNAPSHOT' as const,
        messageId: context.updateId,
        activityType: 'step',
        content: { step: update.step },
      },
    ],
  }
}

describe('durable AG-UI host records', () => {
  it.effect('Should project a person input through the input extension at its record', () =>
    Effect.sync(() => {
      const events = projectDurableAgUi(
        { records: [personInputAt(1, 'user', { ask: 'Build me a tracker' })] },
        { input: personInputExtension() },
      )

      expect(events.map(({ sequence, event }) => ({ sequence, event }))).toEqual([
        { sequence: 1, event: { type: 'TEXT_MESSAGE_START', messageId: 'record-agui-host-1', role: 'user' } },
        {
          sequence: 1,
          event: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'record-agui-host-1', delta: 'Build me a tracker' },
        },
        { sequence: 1, event: { type: 'TEXT_MESSAGE_END', messageId: 'record-agui-host-1' } },
      ])
    }))

  it.effect('Should project nothing for a person input the schema does not decode', () =>
    Effect.sync(() => {
      const events = projectDurableAgUi(
        { records: [personInputAt(1, 'user', 42)] },
        { input: personInputExtension() },
      )

      expect(events).toEqual([])
    }))

  it.effect('Should project an agent update through the update extension', () =>
    Effect.sync(() => {
      const events = projectDurableAgUi(
        { records: [updateAt(3, { step: 'reading files' })] },
        { update: updateExtension() },
      )

      expect(events.map(({ event }) => event)).toEqual([
        { type: 'ACTIVITY_SNAPSHOT', messageId: 'update-3', activityType: 'step', content: { step: 'reading files' } },
      ])
    }))

  it.effect('Should stamp canonical events with their record time only when timestamps are asked for', () =>
    Effect.sync(() => {
      const records = [
        personInputAt(1, 'user', { ask: 'Build me a tracker' }),
        hostRecordAt(2, aguiSettlement('completed'), LATER_AT),
      ]
      const stamped = projectDurableAgUi({ records }, { input: personInputExtension(), timestamps: true })
      const plain = projectDurableAgUi({ records }, { input: personInputExtension() })

      expect(stamped.map(({ sequence, event }) => [sequence, event.timestamp])).toEqual(
        stamped.map(({ sequence }) => [sequence, sequence === 1 ? 1_000 : 5_000]),
      )
      expect(plain.every(({ event }) => event.timestamp === undefined)).toBe(true)
    }))

  it.effect('Should give the streamed projection the same host events as the folded one', () =>
    Effect.gen(function*() {
      const records = [
        personInputAt(1, 'user', { ask: 'Build me a tracker' }),
        updateAt(2, { step: 'reading files' }),
      ]
      const options = { input: personInputExtension(), update: updateExtension(), timestamps: true }
      const streamed = yield* Stream.runCollect(toDurableAgUiEvents(Stream.fromIterable(records), options))

      expect([...streamed]).toEqual(projectDurableAgUi({ records }, options))
    }))
})

const abortAt = (sequence: number) =>
  hostRecordAt(
    sequence,
    Schema.decodeSync(AbortRequested)({
      _tag: 'AbortRequested',
      submissionId: 'submission-journal',
      author: 'person',
      reason: 'stop',
    }),
  )

const factsOf = (events: ReadonlyArray<DurableAgUiEvent>) =>
  events.flatMap(({ event }) => event.type === 'CUSTOM' ? [{ name: event.name, value: event.value }] : [])

describe('durable AG-UI run facts', () => {
  it.effect('Should project an abort request and a settlement as facts only when asked', () =>
    Effect.sync(() => {
      const records = [abortAt(1), settlementAt(2, 'aborted')]

      expect(factsOf(projectDurableAgUi({ records }, { facts: true }))).toEqual([
        {
          name: 'effect_agent.abort_requested',
          value: { submissionId: 'submission-journal', reason: 'stop' },
        },
        {
          name: 'effect_agent.submission_settled',
          value: { submissionId: 'submission-journal', outcome: 'aborted', runId: 'run-agui' },
        },
      ])
      const withFacts = projectDurableAgUi({ records }, { facts: true }).map(({ event }) => event.type)
      expect(withFacts.lastIndexOf('CUSTOM')).toBeLessThan(
        withFacts.findIndex((type) => type === 'RUN_FINISHED' || type === 'RUN_ERROR'),
      )
      expect(projectDurableAgUi({ records })).toEqual(
        projectDurableAgUi({ records }, { facts: true }).filter(({ event }) => event.type !== 'CUSTOM'),
      )
    }))
})

layer(NodeCrypto.layer)('durable AG-UI model response facts', (it) => {
  it.effect('Should name each committed model response turn before its content', () =>
    Effect.gen(function*() {
      const records = envelopesOf([
        yield* turnCanonicalBatch(turnInput(finalTurnAppended, 1, RUN_ID)),
      ])
      const events = projectDurableAgUi({ records }, { facts: true })
      const factAt = events.findIndex(({ event }) => event.type === 'CUSTOM')
      const firstText = events.findIndex(({ event }) => event.type === 'TEXT_MESSAGE_START')

      expect(events[factAt]?.event).toMatchObject({
        name: 'effect_agent.model_response',
        value: { runId: RUN_ID, turn: 1, turnId: turnIdForRun(RUN_ID, 1), usage: [] },
      })
      expect(factAt).toBeLessThan(firstText)
    }))
})
