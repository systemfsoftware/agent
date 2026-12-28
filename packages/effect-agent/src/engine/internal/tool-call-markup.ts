import * as Arr from 'effect/Array'
import * as Option from 'effect/Option'

/** Tags that only a model's own Tool Call syntax uses, by the family that writes them. */
const envelopes: ReadonlyArray<{ readonly tag: RegExp; readonly closes: RegExp }> = [
  // DeepSeek: `<｜DSML｜invoke name="search">`, with either bar and any spacing.
  {
    tag: /<\s*\/?\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*(?:tool_calls|invoke|parameter|calls)\b[^<>]*>?/gu,
    closes: /^<\s*\//,
  },
  // DeepSeek chat template: `<｜tool▁calls▁begin｜>`.
  { tag: /<[｜|]tool[▁_ ](?:calls?[▁_ ](?:begin|end)|sep)[｜|]>/gu, closes: /end[｜|]>$/u },
  // Hermes and GLM: `<tool_call>`. GLM puts `<arg_key>` and `<arg_value>` inside it.
  { tag: /<\/?(?:tool_call|arg_key|arg_value)>/g, closes: /^<\// },
  // MiniMax: `<minimax:tool_call><invoke name="search">`.
  { tag: /<\/?minimax:tool_call>/g, closes: /^<\// },
  // Gemma: `<|tool_call>call:search{…}<tool_call|>`.
  { tag: /<\|tool_call>|<tool_call\|>/g, closes: /\|>$/ },
]

/** Code the model quoted on purpose: a fence, a code span, or a quotation on one line. */
const QUOTED = /(```|~~~)[\s\S]*?(?:\1|$)|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”/g
const AFTER_PARAGRAPH = /\r?\n[ \t]*\r?\n[\s\S]*$/

interface Span {
  readonly start: number
  readonly end: number
}

interface Tag extends Span {
  readonly closes: boolean
}

const spanOf = (match: RegExpExecArray): Span => ({ start: match.index, end: match.index + match[0].length })

const tagsIn = (text: string): ReadonlyArray<Tag> =>
  envelopes
    .flatMap(({ closes, tag }) =>
      Array.from(text.matchAll(tag), (match) => ({ ...spanOf(match), closes: closes.test(match[0]) }))
    )
    .toSorted((left, right) => left.start - right.start)

const holds = (outer: Span, inner: Span): boolean => outer.start <= inner.start && inner.start < outer.end

/** Tags the model did not quote on purpose. */
const calledTags = (text: string): ReadonlyArray<Tag> => {
  const quoted = Array.from(text.matchAll(QUOTED), spanOf)

  return tagsIn(text).filter((tag) => !quoted.some((span) => holds(span, tag)))
}

/** Where the last tag's call ends: at the tag, or after the paragraph it leaves open. */
const callEnd = (text: string, { closes, end }: Tag): number =>
  closes ? end : end + text.slice(end).replace(AFTER_PARAGRAPH, '').length

/** The prose between one call's closing tag and the next call. Anything else between two tags belongs to a call. */
const proseBetween = (text: string, tags: ReadonlyArray<Tag>): ReadonlyArray<string> =>
  Arr.zip(tags, tags.slice(1))
    .filter(([left, right]) => left.closes && !right.closes)
    .map(([left, right]) => text.slice(left.end, right.start).trim())

const withoutCalls = (text: string, tags: Arr.NonEmptyReadonlyArray<Tag>): string =>
  [
    text.slice(0, Arr.headNonEmpty(tags).start).trimEnd(),
    ...proseBetween(text, tags),
    text.slice(callEnd(text, Arr.lastNonEmpty(tags))).trimStart(),
  ]
    .filter((part) => part !== '')
    .join('\n\n')

/**
 * `text` without a Tool Call written as text, or none when it holds no such call outside a quotation.
 *
 * @internal
 */
export const removeToolCallMarkup = (text: string): Option.Option<string> =>
  Option.map(
    Option.liftPredicate(calledTags(text), Arr.isReadonlyArrayNonEmpty),
    (tags) => withoutCalls(text, tags),
  )
