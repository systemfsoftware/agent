import * as Schema from 'effect/Schema'
import * as SchemaTransformation from 'effect/SchemaTransformation'

const ResponseUsage = Schema.Struct({
  inputTokens: Schema.Struct({
    uncached: Schema.optional(Schema.Int),
    total: Schema.optional(Schema.Int),
    cacheRead: Schema.optional(Schema.Int),
    cacheWrite: Schema.optional(Schema.Int),
  }),
  outputTokens: Schema.Struct({
    total: Schema.optional(Schema.Int),
    text: Schema.optional(Schema.Int),
    reasoning: Schema.optional(Schema.Int),
  }),
})

type ResponseUsage = typeof ResponseUsage.Type

const ProviderInputUsage = Schema.Struct({
  uncached: Schema.optional(Schema.Natural),
  total: Schema.optional(Schema.Natural),
  cacheRead: Schema.optional(Schema.Natural),
  cacheWrite: Schema.optional(Schema.Natural),
})

type ProviderInputUsage = typeof ProviderInputUsage.Type

const ProviderOutputUsage = Schema.Struct({
  total: Schema.optional(Schema.Natural),
  text: Schema.optional(Schema.Natural),
  reasoning: Schema.optional(Schema.Natural),
})

type ProviderOutputUsage = typeof ProviderOutputUsage.Type

const countOf = (value: number | undefined): number => value ?? 0

const atMost = (value: number, total: number | undefined): boolean => total === undefined ? true : value <= total

const atMostIfPresent = (value: number | undefined, total: number | undefined): boolean =>
  value === undefined ? true : atMost(value, total)

const combinedAtMost = (used: number, part: number | undefined, total: number | undefined): boolean =>
  part === undefined ? true : atMost(used + part, total)

const inputWithinTotals = (input: ProviderInputUsage): boolean =>
  atMostIfPresent(input.cacheRead, input.total) &&
  combinedAtMost(countOf(input.cacheRead), input.cacheWrite, input.total)

const outputWithinTotals = (output: ProviderOutputUsage): boolean => atMostIfPresent(output.reasoning, output.total)

const valueOr = (value: number | undefined, fallback: number): number => value ?? fallback

const cappedAt = (total: number | undefined, part: number | undefined): number | undefined =>
  part === undefined ? undefined : Math.min(valueOr(total, part), part)

const remainingAfter = (total: number | undefined, used: number): number | undefined =>
  total === undefined ? undefined : total - used

const either = (left: boolean, right: boolean): boolean => left || right

const clampedRemainder = (
  total: number,
  parts: number,
  remainder: number | undefined,
): number | undefined => remainder === undefined ? undefined : Math.min(Math.max(remainder, 0), total - parts)

const cappedRemainder = (
  total: number | undefined,
  parts: number,
  remainder: number | undefined,
): number | undefined => total === undefined ? remainder : clampedRemainder(total, parts, remainder)

const remainderOf = (
  total: number | undefined,
  parts: number,
  remainder: number | undefined,
  capped: boolean,
): number | undefined => capped ? cappedRemainder(total, parts, remainder) : remainder

const optionalReasoning = (value: number | undefined) => value === undefined ? {} : { reasoning: value }
const optionalText = (value: number | undefined) => value === undefined ? {} : { text: value }
const optionalUncached = (value: number | undefined) => value === undefined ? {} : { uncached: value }
const optionalCacheRead = (value: number | undefined) => value === undefined ? {} : { cacheRead: value }
const optionalCacheWrite = (value: number | undefined) => value === undefined ? {} : { cacheWrite: value }

const normalizeInput = (input: ResponseUsage['inputTokens']): ProviderInputUsage => {
  const cacheRead = cappedAt(input.total, input.cacheRead)
  const cacheWrite = cappedAt(remainingAfter(input.total, countOf(cacheRead)), input.cacheWrite)
  const inputCapped = either(cacheRead !== input.cacheRead, cacheWrite !== input.cacheWrite)
  const uncached = remainderOf(input.total, countOf(cacheRead) + countOf(cacheWrite), input.uncached, inputCapped)
  return {
    ...input,
    ...optionalUncached(uncached),
    ...optionalCacheRead(cacheRead),
    ...optionalCacheWrite(cacheWrite),
  }
}

const normalizeOutput = (output: ResponseUsage['outputTokens']): ProviderOutputUsage => {
  const reasoning = cappedAt(output.total, output.reasoning)
  const text = remainderOf(output.total, countOf(reasoning), output.text, reasoning !== output.reasoning)
  return {
    ...output,
    ...optionalText(text),
    ...optionalReasoning(reasoning),
  }
}

export const ProviderUsage = Schema.Struct({
  inputTokens: ProviderInputUsage.check(Schema.makeFilter(inputWithinTotals, {
    title: 'Cached input components fit within the reported input total',
  })),
  outputTokens: ProviderOutputUsage.check(Schema.makeFilter(outputWithinTotals, {
    title: 'Reasoning output fits within the reported output total',
  })),
})

export type ProviderUsage = typeof ProviderUsage.Type

const normalize = (usage: ResponseUsage): ProviderUsage => ({
  inputTokens: normalizeInput(usage.inputTokens),
  outputTokens: normalizeOutput(usage.outputTokens),
})

export const ProviderUsageFromResponseUsage: Schema.Codec<ProviderUsage, ResponseUsage> = Schema.decodeTo<
  typeof ProviderUsage,
  typeof ResponseUsage
>(
  ProviderUsage,
  SchemaTransformation.transform({
    decode: normalize,
    encode: (usage): ResponseUsage => usage,
  }),
)(ResponseUsage)
