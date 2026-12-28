import * as OpenAiClient from '@effect/ai-openai-compat/OpenAiClient'
import * as OpenAiLanguageModel from '@effect/ai-openai-compat/OpenAiLanguageModel'
import * as Model from 'effect/ai/Model'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpServer from 'effect/http/HttpServer'
import * as HttpServerRequest from 'effect/http/HttpServerRequest'
import * as HttpServerResponse from 'effect/http/HttpServerResponse'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import type { ChatRequest, Chunk, Content, Delta } from './stand-in-provider.schema'
import { ChatRequestText, ChunkText } from './stand-in-provider.schema'

export type Reply = ReadonlyArray<typeof Chunk.Type>

export const chunk = ({ id, ...delta }: typeof Delta.Type & { readonly id: string }): typeof Chunk.Type => ({
  id,
  object: 'chat.completion.chunk',
  created: 0,
  model: 'stand-in',
  choices: [{ index: 0, delta, finish_reason: null }],
})

export const finished = ({ id, reason }: { readonly id: string; readonly reason: string }): typeof Chunk.Type => ({
  id,
  object: 'chat.completion.chunk',
  created: 0,
  model: 'stand-in',
  choices: [{ index: 0, delta: {}, finish_reason: reason }],
  // The client skips a chunk whose usage has no total, and its finish reason with it.
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
})

/** One streamed piece of a Tool Call: the first names the Tool, and later ones only add to its arguments. */
export const toolChunk = ({ id, index = 0, name, args }: {
  readonly id: string
  readonly index?: number
  readonly name: string
  readonly args: string
}): typeof Chunk.Type =>
  chunk({
    id,
    role: 'assistant',
    tool_calls: [{ index, id: `${id}-call`, type: 'function', function: { name, arguments: args } }],
  })

export const textOf = (content: typeof Content.Type | undefined): ReadonlyArray<string> =>
  content === undefined || content === null
    ? []
    : typeof content === 'string'
    ? [content]
    : content.flatMap((part) => (part.text === undefined ? [] : [part.text]))

const encodeChunk = Schema.encodeEffect(ChunkText)
const decodeRequest = Schema.decodeEffect(ChatRequestText)

/** Answers each chat request with the next reply over HTTP, and keeps what the client sent. */
export const standInPeer = Effect.fnUntraced(function*(replies: ReadonlyArray<Reply>) {
  const received: Array<typeof ChatRequest.Type> = []
  yield* HttpServer.serveEffect(
    Effect.gen(function*() {
      const request = yield* HttpServerRequest.HttpServerRequest
      const asked = yield* Effect.flatMap(request.text, decodeRequest)
      received.push(asked)
      const reply = replies[Math.min(received.length, replies.length) - 1] ?? []
      const events = yield* Effect.forEach(reply, (each) => encodeChunk(each))
      return HttpServerResponse.text(`${events.map((data) => `data: ${data}\n\n`).join('')}data: [DONE]\n\n`, {
        contentType: 'text/event-stream',
      })
    }).pipe(Effect.orDie),
  )
  return received
})

/** The real OpenAI-compatible client, pointed at the stand-in. */
export const standInModel = Effect.gen(function*() {
  const origin = yield* HttpServer.addressFormattedWith(Effect.succeed)

  return Model.make(
    'openai-compat',
    'stand-in',
    OpenAiLanguageModel.layer({ model: 'stand-in' }).pipe(
      Layer.provide(OpenAiClient.layer({ apiUrl: `${origin.replace('0.0.0.0', '127.0.0.1')}/v1` })),
      Layer.provide(FetchHttpClient.layer),
    ),
  )
})
