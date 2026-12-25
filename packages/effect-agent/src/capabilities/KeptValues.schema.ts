import * as Schema from 'effect/Schema'

/** A name a program chooses. It has at most 63 characters, so no name is also the id of a saved result. */
export const KeptName = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,62}$/)).annotate({
  description: 'Up to 63 letters, digits, - or _, starting with a letter',
})
export type KeptName = typeof KeptName.Type

export class KeptValueError extends Schema.TaggedError<KeptValueError, { readonly brand: unique symbol }>()(
  'KeptValueError',
  {
    reason: Schema.Literals(['unavailable', 'not-found', 'too-large', 'invalid-value']),
    message: Schema.String.check(Schema.isMaxLength(1024)),
  },
) {}

/** The stored form of a kept value. */
export const KeptText = Schema.fromJsonString(Schema.Json)
