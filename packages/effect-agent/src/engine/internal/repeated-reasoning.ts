import * as Arr from 'effect/Array'
import * as Option from 'effect/Option'

/** A short passage must repeat this often, and cover this much text, before it counts. */
const SHORT = { longest: 60, repeats: 4, characters: 180 }
/** A longer passage, or one without a letter or digit, needs this much. */
const LONG = { longest: 1_024, repeats: 3, characters: 1_024 }

const TAIL_CHARACTERS = LONG.longest * LONG.repeats
const CHECK_EVERY = 128
const QUOTED_CHARACTERS = 300

const wordCharacter = /[\p{L}\p{N}]/u
const periods = Arr.range(1, LONG.longest)

/** Characters at the end of `text` that repeat with this period. */
const repeatedLength = (text: string, period: number): number => {
  let start = text.length - 1

  while (text.charCodeAt(start) === text.charCodeAt(start - period)) start -= 1

  return text.length - 1 - start + period
}

const isShort = (text: string, period: number): boolean =>
  period <= SHORT.longest && wordCharacter.test(text.slice(-period))

const requirement = (text: string, period: number) => isShort(text, period) ? SHORT : LONG

const isLoop = (text: string, period: number, repeated: number): boolean => {
  const { characters, repeats } = requirement(text, period)

  return repeated >= Math.max(characters, repeats * period)
}

const repeatedSuffix = (text: string): Option.Option<number> =>
  Arr.findFirst(periods, (period) => {
    const repeated = repeatedLength(text, period)

    return isLoop(text, period, repeated) ? Option.some(repeated) : Option.none()
  })

const pieces = (text: string): ReadonlyArray<string> =>
  Array.from(
    { length: Math.floor(text.length / CHECK_EVERY) },
    (_, index) => text.slice(index * CHECK_EVERY, (index + 1) * CHECK_EVERY),
  )

/**
 * Watches one reply's reasoning for a passage that repeats exactly. `add` answers the last part
 * before the repetition once it is found. Only a bounded tail is kept, and it is read again after
 * every 128 characters, so a long reply costs little.
 *
 * @internal
 */
export const watchReasoning = (): { readonly add: (delta: string) => Option.Option<string> } => {
  let tail = ''
  let unread = ''

  const read = (piece: string): Option.Option<string> => {
    tail = (tail + piece).slice(-TAIL_CHARACTERS - QUOTED_CHARACTERS)

    return Option.map(
      repeatedSuffix(tail),
      (repeated) => tail.slice(0, tail.length - repeated).slice(-QUOTED_CHARACTERS).trim(),
    )
  }

  return {
    add: (delta) => {
      const text = unread + delta
      const ready = pieces(text)

      unread = text.slice(ready.length * CHECK_EVERY)

      return Arr.findFirst(ready, read)
    },
  }
}
