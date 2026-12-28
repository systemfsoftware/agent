import type * as Prompt from 'effect/ai/Prompt'
import * as Response from 'effect/ai/Response'
import * as HashSet from 'effect/HashSet'
import * as Match from 'effect/Match'
import * as MutableHashMap from 'effect/MutableHashMap'
import * as Option from 'effect/Option'
import * as Stream from 'effect/Stream'

interface EarlierCalls {
  readonly prompt: Prompt.Prompt
  readonly hasRecorded: (toolCallId: string) => boolean
}

const callIdsIn = (prompt: Prompt.Prompt): ReadonlyArray<string> =>
  prompt.content
    .flatMap((message) => message.role === 'assistant' ? message.content : [])
    .flatMap((part) => part.type === 'tool-call' ? [part.id] : [])

const MAX_ID_LENGTH = 128
const MAX_KEPT_ID = MAX_ID_LENGTH - '_1000000'.length

const numberedFrom = (count: number, id: string, isUsed: (id: string) => boolean): string => {
  const numbered = `${id.slice(0, MAX_KEPT_ID)}_${count}`

  return isUsed(numbered) ? numberedFrom(count + 1, id, isUsed) : numbered
}

/** @internal */
export const withUnusedToolCallIds = ({ hasRecorded, prompt }: EarlierCalls) =>
<Error, Requirements>(
  stream: Stream.Stream<Response.AnyPart, Error, Requirements>,
): Stream.Stream<Response.AnyPart, Error, Requirements> =>
  Stream.suspend(() => {
    const inPrompt = prompt.pipe(callIdsIn, HashSet.fromIterable)
    const isUsed = (id: string): boolean => HashSet.has(inPrompt, id) || hasRecorded(id)
    const ids = MutableHashMap.empty<string, string>()
    const idGiven = (id: string): string => Option.getOrElse(MutableHashMap.get(ids, id), () => id)

    const idFor = (id: string): string =>
      Option.getOrElse(MutableHashMap.get(ids, id), () => {
        const next = isUsed(id) ? numberedFrom(2, id, isUsed) : id

        MutableHashMap.set(ids, id, next)

        return next
      })

    const renamed = Match.type<Response.AnyPart>().pipe(
      Match.when(
        { type: 'tool-call', providerExecuted: false },
        (part) =>
          Response.makePart('tool-call', {
            id: idFor(part.id),
            name: part.name,
            params: part.params,
            providerExecuted: false,
            metadata: part.metadata,
          }),
      ),
      Match.when(
        { type: 'tool-params-start', providerExecuted: false },
        (part) =>
          Response.makePart('tool-params-start', {
            id: idFor(part.id),
            name: part.name,
            providerExecuted: false,
            metadata: part.metadata,
          }),
      ),
      Match.when(
        { type: 'tool-params-delta' },
        ({ delta, id, metadata }) => Response.makePart('tool-params-delta', { id: idGiven(id), delta, metadata }),
      ),
      Match.when(
        { type: 'tool-params-end' },
        ({ id, metadata }) => Response.makePart('tool-params-end', { id: idGiven(id), metadata }),
      ),
      Match.orElse((part) => part),
    )

    return Stream.map(stream, renamed)
  })
