import type * as Prompt from 'effect/ai/Prompt'
import type * as Response from 'effect/ai/Response'
import * as Arr from 'effect/Array'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'

import type { ReplyCorrectionPolicy } from '../../core/AgentPolicy'
import {
  corrected,
  isCorrectionResult,
  isCorrectionText,
  type ReplyCorrection,
  type ReplyCorrectionKind,
  type ReplyVerdict,
} from './reply-verdict.schema'

/** @internal */
export interface BrokenArguments {
  readonly toolName: string
  readonly where: string
}

/** @internal */
export interface FinishedReply {
  /** `length` also stands for a reply that was cut before the provider gave a reason. */
  readonly reason: Response.FinishReason
  /** The reply's text, after any Tool Call markup was removed. */
  readonly text: string
  readonly removedMarkup: boolean
  readonly reasoned: boolean
  /** What reasoning held before it began to repeat, when that cut the reply. */
  readonly repeatedAfter: string | undefined
  readonly applicationCalls: number
  readonly providerCalls: number
  readonly brokenArguments: BrokenArguments | undefined
  readonly unknownTools: ReadonlyArray<string>
  readonly availableTools: ReadonlyArray<string>
  readonly completionTool: string | undefined
  /** Without a policy, a reply that cannot be used fails the Run. */
  readonly policy: ReplyCorrectionPolicy | undefined
}

const all = (conditions: ReadonlyArray<boolean>): boolean => conditions.every(Boolean)
const any = (conditions: ReadonlyArray<boolean>): boolean => conditions.some(Boolean)

const when = (
  conditions: ReadonlyArray<boolean>,
  kind: ReplyCorrectionKind,
  text: string,
): Option.Option<ReplyCorrection> => all(conditions) ? Option.some(corrected({ kind, text })) : Option.none()

const isBlank = ({ text }: FinishedReply): boolean => text.trim() === ''
const reachedLimit = ({ reason }: FinishedReply): boolean => reason === 'length'
const named = (names: ReadonlyArray<string>): string => Arr.dedupe(names).join(', ')
const existing = ({ availableTools }: FinishedReply): string => `The Tools that exist are: ${named(availableTools)}.`

const act = ({ completionTool }: FinishedReply): string =>
  completionTool === undefined ? 'call a Tool or give the answer' : 'call a Tool'

const quoted = (before: string): string => before === '' ? '' : ` The last part before the repetition was: "${before}"`

const sendAgain = ({ completionTool }: FinishedReply): string =>
  completionTool === undefined
    ? 'It reached the output limit before the answer was complete. Send the whole answer again, shorter.'
    : 'It reached the output limit, and nothing in it ran. Send the work again in smaller pieces, one piece in each reply.'

const advice = ({ policy }: FinishedReply): string =>
  Option.match(Option.fromUndefinedOr(policy?.unknownToolAdvice), { onNone: () => '', onSome: (text) => ` ${text}` })

/** Every way a reply can be unusable, the first that holds first. */
const corrections: ReadonlyArray<(reply: FinishedReply) => Option.Option<ReplyCorrection>> = [
  (reply) =>
    Option.map(Option.fromUndefinedOr(reply.repeatedAfter), (before) =>
      corrected({
        kind: 'repeated-reasoning',
        text: `Its reasoning repeated the same passage over and over, so it was cut off and nothing in it ran.${
          quoted(before)
        }\nStop reasoning now and act: ${act(reply)}.`,
      })),
  (reply) =>
    Option.map(Option.fromUndefinedOr(reply.brokenArguments), ({ toolName, where }) =>
      corrected({
        kind: 'invalid-arguments',
        text:
          `The arguments of ${toolName} are not valid JSON: ${where} Nothing in that reply ran. Send the call again with complete JSON arguments, and send less at once if they were long.`,
      })),
  (reply) =>
    when(
      [reachedLimit(reply), reply.applicationCalls > 0],
      'output-limit',
      'It reached the output limit, so none of its Tool Calls ran. Send the work again in smaller pieces, one piece in each reply.',
    ),
  (reply) =>
    when(
      [reachedLimit(reply), isBlank(reply), reply.reasoned],
      'reasoning-limit',
      'Its reasoning alone reached the output limit, so it held no Tool Call and no answer. Take only the next step now.',
    ),
  (reply) => when([reachedLimit(reply)], 'output-limit', sendAgain(reply)),
  (reply) =>
    when(
      [reply.unknownTools.length > 0],
      'unknown-tool',
      `It called ${named(reply.unknownTools)}, which does not exist, so nothing in it ran. ${existing(reply)}${
        advice(reply)
      }`,
    ),
  (reply) =>
    when(
      [reply.removedMarkup, reply.applicationCalls + reply.providerCalls === 0],
      'call-as-text',
      `It wrote a Tool Call as text, so nothing ran and that text was removed. Call the Tool itself instead. ${
        existing(reply)
      }`,
    ),
]

const correctionFor = (reply: FinishedReply): Option.Option<ReplyCorrection> =>
  Option.flatMap(Option.fromUndefinedOr(reply.policy), () => Arr.findFirst(corrections, (correct) => correct(reply)))

const correctOrFail = (reply: FinishedReply, correction: ReplyCorrection): ReplyVerdict =>
  // Work the provider already ran has no call left open to answer.
  reply.providerCalls > 0
    ? { _tag: 'Fail', message: `Model reply with provider Tool Calls could not be used (${correction.kind})` }
    : { _tag: 'Correct', correction }

const answered = (reply: FinishedReply, correction: ReplyCorrection): ReplyVerdict =>
  reply.applicationCalls > 0 ? { _tag: 'Reject', correction } : correctOrFail(reply, correction)

const runCalls = (reason: Response.FinishReason): ReplyVerdict =>
  reason === 'length'
    ? { _tag: 'Fail', message: `Model declared Tool Calls with incompatible finish reason ${reason}` }
    : { _tag: 'Run', reason }

/** A label the provider did not map says nothing about the reply, so what it holds decides. */
const isUnlabelledAnswer = (reply: FinishedReply): boolean =>
  all([
    reply.policy !== undefined,
    ['other', 'unknown'].includes(reply.reason),
    any([reply.completionTool !== undefined, !isBlank(reply)]),
  ])

const finish = (reply: FinishedReply): ReplyVerdict =>
  any([reply.reason === 'stop', isUnlabelledAnswer(reply)])
    ? { _tag: 'Finish' }
    : { _tag: 'Fail', message: `Model stopped without a final answer (${reply.reason})` }

const accepted = (reply: FinishedReply): ReplyVerdict =>
  reply.applicationCalls + reply.providerCalls > 0 ? runCalls(reply.reason) : finish(reply)

/**
 * The one decision about a reply: run its calls, answer it with a correction, finish, or fail.
 *
 * @internal
 */
export const judgeReply = (reply: FinishedReply): ReplyVerdict =>
  Option.match(correctionFor(reply), {
    onNone: () => accepted(reply),
    onSome: (correction) => answered(reply, correction),
  })

const isRejection = (part: Prompt.ToolMessagePart): boolean =>
  part.type === 'tool-result' && isCorrectionResult(part.result)

const isCorrectionPart = (part: Prompt.UserMessagePart): boolean => part.type === 'text' && isCorrectionText(part.text)

/**
 * Whether history holds this message as a correction the loop sent.
 *
 * @internal
 */
export const isCorrection = (message: Prompt.Message): boolean =>
  Match.value(message).pipe(
    Match.when({ role: 'user' }, ({ content }) => content.some(isCorrectionPart)),
    Match.when({ role: 'tool' }, ({ content }) => content.some(isRejection)),
    Match.orElse(() => false),
  )

/**
 * Corrections since the last reply that ran, as history still shows them.
 *
 * @internal
 */
export const correctionsInARow = ({ content }: Prompt.Prompt): number => {
  const ran = content.findLastIndex((message) => message.role === 'tool' && !isCorrection(message))

  return content.slice(ran + 1).filter(isCorrection).length
}
