import * as OpenAiClient from '@effect/ai-openai-compat/OpenAiClient'
import * as OpenAiLanguageModel from '@effect/ai-openai-compat/OpenAiLanguageModel'
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as Agent from '@systemfsoftware/agent/agent'
import { MissingCompletionPolicy } from '@systemfsoftware/agent/agent-policy'
import * as AgentRuntime from '@systemfsoftware/agent/agent-runtime'
import { IdGenerator } from '@systemfsoftware/agent/id-generator'
import { RunId, ThreadId, TurnId } from '@systemfsoftware/agent/identifiers'
import { RunContextPreparationPassthrough } from '@systemfsoftware/agent/run-options'
import { ThreadHistory } from '@systemfsoftware/agent/thread-history'
import { ToolResultBounds } from '@systemfsoftware/agent/tool-result'
import { ToolResultId, ToolResultPage, ToolResultStorage } from '@systemfsoftware/agent/tool-result-storage'
import { Gherkin, Given, it, makeFeature, Then, When } from '@systemfsoftware/effect-gherkin-spec'
import * as Model from 'effect/ai/Model'
import * as Prompt from 'effect/ai/Prompt'
import * as Tool from 'effect/ai/Tool'
import * as Toolkit from 'effect/ai/Toolkit'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpServer from 'effect/http/HttpServer'
import * as HttpServerRequest from 'effect/http/HttpServerRequest'
import * as HttpServerResponse from 'effect/http/HttpServerResponse'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { ChatRequest, Chunk, Content, Delta } from './__fixtures__/stand-in-provider.schema'
import { ChatRequestText, ChunkText } from './__fixtures__/stand-in-provider.schema'

let threadSequence = 0

const tools = Toolkit.make(
  Tool.make('search', {
    parameters: Schema.Struct({ query: Schema.String }),
    success: Schema.String,
  }),
  Tool.make('complete', {
    parameters: Schema.Struct({ answer: Schema.String }),
    success: Schema.String,
  }),
)

const handlers = tools.toLayer({
  search: ({ query }) => Effect.succeed(query),
  complete: ({ answer }) => Effect.succeed(answer),
})

const reminder = 'Plain text ends nothing here. Call a Tool to continue, or complete to finish.'

const remindOnce = MissingCompletionPolicy.make({ reminder, limit: 1 })

const definition = (missingCompletion: MissingCompletionPolicy | undefined) =>
  Agent.make('missing-completion', {
    input: Schema.String,
    output: Schema.String,
    instructions: 'Finish by calling complete.',
    toolkit: tools,
    completion: { tool: 'complete', project: ({ result }) => result },
    policy: {
      maxTurns: 8,
      maxToolCalls: 8,
      maxDuration: '30 seconds',
      toolConcurrency: 1,
      ...(missingCompletion === undefined ? {} : { missingCompletion }),
    },
  })

const completionLessDefinition = (missingCompletion: MissingCompletionPolicy) =>
  Agent.make('missing-completion', {
    input: Schema.String,
    output: Schema.String,
    instructions: 'Answer plainly.',
    toolkit: tools,
    policy: {
      maxTurns: 8,
      maxToolCalls: 8,
      maxDuration: '30 seconds',
      toolConcurrency: 1,
      missingCompletion,
    },
  })

type Reply = ReadonlyArray<typeof Chunk.Type>

const chunk = (id: string, delta: typeof Delta.Type): typeof Chunk.Type => ({
  id,
  object: 'chat.completion.chunk',
  created: 0,
  model: 'stand-in',
  choices: [{ index: 0, delta, finish_reason: null }],
})

const finished = (id: string, reason: 'stop' | 'tool_calls'): typeof Chunk.Type => ({
  id,
  object: 'chat.completion.chunk',
  created: 0,
  model: 'stand-in',
  choices: [{ index: 0, delta: {}, finish_reason: reason }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
})

const prose = (id: string, text: string): Reply => [
  chunk(id, { role: 'assistant', content: text }),
  finished(id, 'stop'),
]

const toolTurn = (id: string, name: string, args: string): Reply => [
  chunk(id, {
    role: 'assistant',
    tool_calls: [{ index: 0, id: `${id}-call`, type: 'function', function: { name, arguments: args } }],
  }),
  finished(id, 'tool_calls'),
]

const complete = toolTurn('final', 'complete', '{"answer":"done"}')

const textOf = (content: typeof Content.Type | undefined): ReadonlyArray<string> =>
  content === undefined || content === null
    ? []
    : typeof content === 'string'
    ? [content]
    : content.flatMap((part) => (part.text === undefined ? [] : [part.text]))

const seenBy = (request: typeof ChatRequest.Type, inspectReminder = false) => {
  const users = request.messages.flatMap((message) => (message.role === 'user' ? textOf(message.content) : []))
  return {
    narration: request.messages.flatMap((message) => (message.role === 'assistant' ? textOf(message.content) : [])),
    lastUserText: users.at(-1) ?? '',
    ...(inspectReminder ? { reminders: users.filter((text) => text === reminder).length } : {}),
  }
}

const encodeChunk = Schema.encodeEffect(ChunkText)
const decodeRequest = Schema.decodeEffect(ChatRequestText)

const standInPeer = Effect.fnUntraced(function*(replies: ReadonlyArray<Reply>) {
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

interface WalkOptions {
  readonly resume?: { readonly history: Prompt.Prompt; readonly committedTurns: number }
  readonly followUp?: string
  readonly inspectReminder?: boolean
  readonly completionRequired?: boolean
}

const walked = Effect.fnUntraced(
  function*(
    missingCompletion: MissingCompletionPolicy | undefined,
    replies: ReadonlyArray<Reply>,
    walkOptions?: WalkOptions,
  ) {
    const received = yield* standInPeer(replies)
    const origin = yield* HttpServer.addressFormattedWith(Effect.succeed)
    const model = Model.make(
      'openai-compat',
      'stand-in',
      OpenAiLanguageModel.layer({ model: 'stand-in' }).pipe(
        Layer.provide(OpenAiClient.layer({ apiUrl: `${origin.replace('0.0.0.0', '127.0.0.1')}/v1` })),
        Layer.provide(FetchHttpClient.layer),
      ),
    )
    let followUpDrained = false
    const followUp = walkOptions?.followUp
    const resume = walkOptions?.resume
    const selected = walkOptions?.completionRequired === false
      ? completionLessDefinition(missingCompletion ?? remindOnce)
      : definition(missingCompletion)
    const exit = yield* AgentRuntime.runUnknown(Agent.withModel(selected, model), 'go', {
      ...(resume === undefined ? {} : {
        history: resume.history,
        resumeUsage: {
          modelCalls: resume.committedTurns,
          committedTurns: resume.committedTurns,
          toolCalls: 0,
          inputTokens: 10 * resume.committedTurns,
          outputTokens: 5 * resume.committedTurns,
          lastInputTokens: 10,
          lastOutputTokens: 5,
          costMicrousd: 0,
          programmaticToolCalls: 0,
          consecutiveToolFailures: 0,
          finalizationUsed: false,
        },
      }),
      ...(followUp === undefined ? {} : {
        input: {
          drain: () =>
            Effect.sync(() => {
              if (followUpDrained) return []
              followUpDrained = true
              return [{ kind: 'follow-up' as const, input: followUp }]
            }),
        },
      }),
    }).pipe(
      Effect.provide([handlers, RunContextPreparationPassthrough, ThreadHistory.layer]),
      Effect.exit,
    )
    return {
      output: Exit.isSuccess(exit) ? Option.some(exit.value.output) : Option.none(),
      failure: Exit.isFailure(exit)
        ? Option.map(
          Cause.findErrorOption(exit.cause),
          (error) => error instanceof Error ? error.message : Cause.pretty(Cause.fail(error)),
        )
        : Option.none(),
      calls: received.map((request) => seenBy(request, walkOptions?.inspectReminder === true)),
    }
  },
  Effect.scoped,
  Effect.provide(NodeHttpServer.layerTest),
  Effect.orDie,
)

const identifiers = Layer.succeed(IdGenerator, {
  nextThreadId: Effect.sync(() => ThreadId.make(`missing-completion-thread-${++threadSequence}`)),
  nextRunId: Effect.succeed(RunId.make('missing-completion-run')),
  nextTurnId: Effect.succeed(TurnId.make('missing-completion-turn')),
})

const saves = Toolkit.make(
  Tool.make('work', {
    parameters: Schema.Struct({ saved: Schema.Boolean, chars: Schema.Natural }),
    success: Schema.Struct({ printed: Schema.String, saved: Schema.Boolean }),
  }),
)

const saving = saves.toLayer({ work: ({ saved, chars }) => Effect.succeed({ printed: 'x'.repeat(chars), saved }) })

/** One Tool does the ordinary work and, when it saved, ends the Run. A result over 1 KB is cut. */
const savingDefinition = Agent.make('saves-its-work', {
  input: Schema.String,
  output: Schema.String,
  instructions: 'Work, then save.',
  toolkit: saves,
  completion: {
    tool: 'work',
    completes: ({ result }) => result.saved,
    project: ({ result }) => `saved ${result.printed.length}`,
  },
  policy: {
    maxTurns: 4,
    maxToolCalls: 4,
    maxDuration: '30 seconds',
    toolConcurrency: 1,
    toolResultBounds: ToolResultBounds.make({ maxBytes: 1_024 }),
  },
})

const memoryStore = Layer.sync(ToolResultStorage, () => {
  const held = new Map<string, string>()
  return {
    save: ({ text }) =>
      Effect.sync(() => {
        const id = ToolResultId.make(held.size.toString(16).padStart(64, '0'))
        held.set(id, text)
        return id
      }),
    read: ({ id, offset, maxChars }) =>
      Effect.sync(() => {
        const text = held.get(id) ?? ''
        const end = offset + maxChars
        return ToolResultPage.make({
          id,
          offset,
          text: text.slice(offset, end),
          nextOffset: end < text.length ? end : null,
        })
      }),
  }
})

const noStore = Layer.succeed(ToolResultStorage, undefined)

const worked = Effect.fnUntraced(
  function*(store: typeof memoryStore, replies: ReadonlyArray<Reply>) {
    const received = yield* standInPeer(replies)
    const origin = yield* HttpServer.addressFormattedWith(Effect.succeed)
    const model = Model.make(
      'openai-compat',
      'stand-in',
      OpenAiLanguageModel.layer({ model: 'stand-in' }).pipe(
        Layer.provide(OpenAiClient.layer({ apiUrl: `${origin.replace('0.0.0.0', '127.0.0.1')}/v1` })),
        Layer.provide(FetchHttpClient.layer),
      ),
    )
    const run = yield* AgentRuntime.runUnknown(Agent.withModel(savingDefinition, model), 'go').pipe(
      Effect.provide([saving, store, RunContextPreparationPassthrough, ThreadHistory.layer]),
    )
    const cutResultsTold = received.map(({ messages }) =>
      messages.filter(({ role, content }) =>
        role === 'tool' && textOf(content).some((text) => text.includes('truncatedToolResult'))
      ).length
    )
    return { output: run.output, cutResultsTold }
  },
  Effect.scoped,
  Effect.provide(NodeHttpServer.layerTest),
  Effect.orDie,
)

const longLook = toolTurn('look', 'work', '{"saved":false,"chars":9000}')
const shortSave = toolTurn('save', 'work', '{"saved":true,"chars":2}')
const longSave = toolTurn('save', 'work', '{"saved":true,"chars":9000}')

const Feature = makeFeature({ it })

Feature('A Run that only its completion Tool can end')
  .live('each scenario drives the OpenAI-compatible client against a local stand-in provider')
  .withLayer(identifiers)
  .body(({ scenario }) => {
    scenario(
      'With no reminder policy, the first plain-text Turn fails the Run',
      Gherkin.Do.pipe(
        Given('an agent that declares no reminder policy')('policy', () => Effect.undefined),
        When('the provider narrates instead of calling a Tool')(
          'run',
          ({ policy }) => walked(policy, [prose('narration', 'I will save it now.'), complete]),
        ),
        Then('the provider was asked once and the Run fails, naming the completion Tool')((scope, expect) =>
          expect(scope.run).toEqual({
            output: Option.none(),
            failure: Option.some('Model stopped without required completion Tool complete'),
            calls: [{ narration: [], lastUserText: '"go"' }],
          })
        ),
      ),
    )

    scenario(
      'With a reminder policy, the narration stays in history and the reminder lets the Run complete',
      Gherkin.Do.pipe(
        Given('an agent that reminds the model once')('policy', () => Effect.succeed(remindOnce)),
        When('the provider narrates once, then calls the completion Tool')(
          'run',
          ({ policy }) => walked(policy, [prose('narration', 'I will save it now.'), complete]),
        ),
        Then('the second request carried the narration and then the reminder, and the Run completes')((
          scope,
          expect,
        ) =>
          expect(scope.run).toEqual({
            output: Option.some('done'),
            failure: Option.none(),
            calls: [
              { narration: [], lastUserText: '"go"' },
              { narration: ['I will save it now.'], lastUserText: reminder },
            ],
          })
        ),
      ),
    )

    scenario(
      'More plain-text Turns in a row than the limit fail the Run',
      Gherkin.Do.pipe(
        Given('an agent that reminds the model once')('policy', () => Effect.succeed(remindOnce)),
        When('the provider narrates twice in a row')(
          'run',
          ({ policy }) => walked(policy, [prose('first', 'Thinking.'), prose('second', 'Still thinking.'), complete]),
        ),
        Then('the Run fails after the second narration, counting the Turns in a row')((scope, expect) =>
          expect(scope.run).toEqual({
            output: Option.none(),
            failure: Option.some('Model stopped without required completion Tool complete on 2 Turns in a row'),
            calls: [
              { narration: [], lastUserText: '"go"' },
              { narration: ['Thinking.'], lastUserText: reminder },
            ],
          })
        ),
      ),
    )

    scenario(
      'A Tool Call between two plain-text Turns resets the count',
      Gherkin.Do.pipe(
        Given('an agent that reminds the model once')('policy', () => Effect.succeed(remindOnce)),
        When('the provider narrates, searches, narrates again, then completes')('run', ({ policy }) =>
          walked(policy, [
            prose('first', 'Thinking.'),
            toolTurn('look', 'search', '{"query":"kit"}'),
            prose('second', 'Now I know.'),
            complete,
          ])),
        Then('the Run completes after four requests')((scope, expect) =>
          expect(scope.run).toEqual({
            output: Option.some('done'),
            failure: Option.none(),
            calls: [
              { narration: [], lastUserText: '"go"' },
              { narration: ['Thinking.'], lastUserText: reminder },
              { narration: ['Thinking.'], lastUserText: reminder },
              { narration: ['Thinking.', 'Now I know.'], lastUserText: reminder },
            ],
          })
        ),
      ),
    )

    scenario(
      'A resumed Run keeps the spent reminder budget and pending reminder',
      Gherkin.Do.pipe(
        Given('a Run that has already used its only reminder')(
          'run',
          () =>
            walked(remindOnce, [prose('resumed', 'Still thinking.'), complete], {
              resume: {
                committedTurns: 1,
                history: Prompt.make([
                  { role: 'user', content: 'go' },
                  { role: 'assistant', content: 'Thinking.' },
                ]),
              },
            }),
        ),
        Then('the restored reminder is sent and the next plain-text Turn fails')((scope, expect) =>
          expect(scope.run).toEqual({
            output: Option.none(),
            failure: Option.some('Model stopped without required completion Tool complete on 2 Turns in a row'),
            calls: [{ narration: ['Thinking.'], lastUserText: reminder }],
          })
        ),
      ),
    )

    scenario(
      'A follow-up already queued when the model narrates stays ahead of the reminder',
      Gherkin.Do.pipe(
        Given('an agent with two reminders and an already queued follow-up')(
          'run',
          () =>
            walked(MissingCompletionPolicy.make({ reminder, limit: 2 }), [
              prose('first', 'Thinking.'),
              prose('second', 'Still thinking.'),
              complete,
            ], { followUp: 'already queued' }),
        ),
        Then('the follow-up is the next input and the reminder follows it')((scope, expect) =>
          expect(scope.run).toEqual({
            output: Option.some('done'),
            failure: Option.none(),
            calls: [
              { narration: [], lastUserText: '"go"' },
              { narration: ['Thinking.'], lastUserText: 'already queued' },
              { narration: ['Thinking.', 'Still thinking.'], lastUserText: reminder },
            ],
          })
        ),
      ),
    )

    scenario(
      'A resumed Run does not repeat a reminder already committed after the latest response',
      Gherkin.Do.pipe(
        Given('a resumed response already followed by its reminder')('run', () =>
          walked(remindOnce, [complete], {
            inspectReminder: true,
            resume: {
              committedTurns: 1,
              history: Prompt.make([
                { role: 'user', content: 'go' },
                { role: 'assistant', content: 'Thinking.' },
                { role: 'user', content: reminder },
              ]),
            },
          })),
        Then('the committed reminder is the input and the completion Tool finishes')((scope, expect) =>
          expect(scope.run).toEqual({
            output: Option.some('done'),
            failure: Option.none(),
            calls: [{ narration: ['Thinking.'], lastUserText: '"go"', reminders: 1 }],
          })
        ),
      ),
    )

    scenario(
      'A resumed Run without a restored reminder still drains its queued follow-up',
      Gherkin.Do.pipe(
        Given('a resumed response with later input and no pending reminder')(
          'run',
          () =>
            walked(remindOnce, [complete], {
              followUp: 'new follow-up',
              resume: {
                committedTurns: 1,
                history: Prompt.make([
                  { role: 'user', content: 'go' },
                  { role: 'assistant', content: 'Thinking.' },
                  { role: 'user', content: 'later input' },
                ]),
              },
            }),
        ),
        Then('the queued follow-up reaches the first resumed request')((scope, expect) =>
          expect(scope.run).toEqual({
            output: Option.some('done'),
            failure: Option.none(),
            calls: [{ narration: ['Thinking.'], lastUserText: 'new follow-up' }],
          })
        ),
      ),
    )

    scenario(
      'A completion-less agent does not restore a missing-completion reminder',
      Gherkin.Do.pipe(
        Given('a completion-less definition resumed after plain text')(
          'run',
          () =>
            walked(remindOnce, [prose('final', '"done"')], {
              completionRequired: false,
              inspectReminder: true,
              resume: {
                committedTurns: 1,
                history: Prompt.make([
                  { role: 'user', content: 'go' },
                  { role: 'assistant', content: 'Thinking.' },
                ]),
              },
            }),
        ),
        Then('the response completes without a policy reminder')((scope, expect) =>
          expect(scope.run).toEqual({
            output: Option.some('done'),
            failure: Option.none(),
            calls: [{ narration: ['Thinking.'], lastUserText: '"go"', reminders: 0 }],
          })
        ),
      ),
    )

    scenario(
      'A long result that finishes nothing leaves the Run going',
      Gherkin.Do.pipe(
        When('the Tool looks around at length, then saves')('run', () => worked(memoryStore, [longLook, shortSave])),
        Then('the provider is asked again with the cut result, and the save ends the Run')((scope, expect) =>
          expect(scope.run).toEqual({ output: 'saved 2', cutResultsTold: [0, 1] })
        ),
      ),
    )

    scenario(
      'A long result that saved ends the Run from the copy the host kept',
      Gherkin.Do.pipe(
        When('the Tool saves and prints at length')('run', () => worked(memoryStore, [longSave, shortSave])),
        Then('the Run ends at once with the whole result')((scope, expect) =>
          expect(scope.run).toEqual({ output: 'saved 9000', cutResultsTold: [0] })
        ),
      ),
    )

    scenario(
      'A long result the host keeps no copy of leaves the Run going',
      Gherkin.Do.pipe(
        When('the Tool looks around at length on a host without a store')(
          'run',
          () => worked(noStore, [longLook, shortSave]),
        ),
        Then('the provider is asked again with the cut result, and the save ends the Run')((scope, expect) =>
          expect(scope.run).toEqual({ output: 'saved 2', cutResultsTold: [0, 1] })
        ),
      ),
    )
  })
