import * as Tool from 'effect/ai/Tool'
import * as Result from 'effect/Result'

const NEARBY_CHARACTERS = 40

/** How an engine reports text that stops too early, when it gives no position for it. */
const STOPS_EARLY = /unexpected (?:end|eof)|unterminated/i

const quote = (text: string): string => `\`${text}\``

const readError = (text: string): Result.Result<string, string> =>
  Result.try({
    try: () => {
      Tool.unsafeSecureJsonParse(text)

      return ''
    },
    catch: (cause) => cause instanceof Error ? cause.message : '',
  })

/** The position an engine names, or `NaN`. */
const reportedPosition = (message: string): number => Number(message.replace(/^.* in JSON at position (\d+).*$/s, '$1'))

/** Whether more characters could still make this JSON: an error past the last one only says it stops early. */
const canContinue = (text: string): boolean =>
  Result.match(readError(text), {
    onFailure: (message) => STOPS_EARLY.test(message) || reportedPosition(message) >= text.length,
    onSuccess: () => true,
  })

/** Halves the range between a prefix that is sound and one that is not until they are neighbours. */
const soundLength = (text: string, sound: number, broken: number): number => {
  const middle = Math.ceil((sound + broken) / 2)

  return middle === broken ? sound : narrowed(text, sound, middle, broken)
}

const narrowed = (text: string, sound: number, middle: number, broken: number): number =>
  canContinue(text.slice(0, middle)) ? soundLength(text, middle, broken) : soundLength(text, sound, middle)

const describeCut = (text: string): string =>
  `they end after ${text.length} characters with ${quote(text.slice(-NEARBY_CHARACTERS))}.`

const describeError = (text: string, at: number): string =>
  `reading them failed at character ${at + 1}, near ${
    quote(text.slice(Math.max(0, at - NEARBY_CHARACTERS / 2), at + NEARBY_CHARACTERS / 2))
  }.`

const describeText = (text: string): string =>
  canContinue(text) ? describeCut(text) : describeError(text, soundLength(text, 0, text.length))

/**
 * Names the place where a call's arguments stop being JSON.
 *
 * @internal
 */
export const describeBrokenArguments = (text: string): string =>
  text.trim() === '' ? 'they were empty.' : describeText(text)
