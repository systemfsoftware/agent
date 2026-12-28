import * as Schema from 'effect/Schema'

/**
 * What was wrong with a reply that `AgentPolicy.replyCorrection` answered.
 *
 * @internal
 */
export const ReplyCorrectionKind = Schema.Literals([
  'output-limit',
  'reasoning-limit',
  'invalid-arguments',
  'unknown-tool',
  'call-as-text',
  'repeated-reasoning',
])
/** @internal */
export type ReplyCorrectionKind = typeof ReplyCorrectionKind.Type

const OPENING = 'Your last reply could not be used.'

const CorrectionText = Schema.TemplateLiteral([OPENING, Schema.String])

/** @internal */
export const ReplyCorrection = Schema.Struct({ kind: ReplyCorrectionKind, message: CorrectionText })
/** @internal */
export type ReplyCorrection = typeof ReplyCorrection.Type

/**
 * What the loop does with a finished reply. `Run` cannot hold a reply that reached its output limit.
 *
 * @internal
 */
export const ReplyVerdict = Schema.TaggedUnion({
  Run: { reason: Schema.Literals(['stop', 'content-filter', 'tool-calls', 'error', 'pause', 'other', 'unknown']) },
  Finish: {},
  Reject: { correction: ReplyCorrection },
  Correct: { correction: ReplyCorrection },
  Fail: { message: Schema.String },
})
/** @internal */
export type ReplyVerdict = typeof ReplyVerdict.Type

/**
 * Every correction opens with the same sentence, so a resumed Run can tell one from other input.
 *
 * @internal
 */
export const corrected = ({ kind, text }: {
  readonly kind: ReplyCorrectionKind
  readonly text: string
}): ReplyCorrection => ({
  kind,
  message: `${OPENING} ${text}`,
})

/** @internal */
export const isCorrectionText = Schema.is(CorrectionText)

/** @internal */
export const isCorrectionResult = Schema.is(Schema.Struct({ message: CorrectionText }))
