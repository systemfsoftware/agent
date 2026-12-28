import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as Agent from '@systemfsoftware/agent/agent'
import { MissingCompletionPolicy } from '@systemfsoftware/agent/agent-policy'
import * as AgentRuntime from '@systemfsoftware/agent/agent-runtime'
import { IdGenerator } from '@systemfsoftware/agent/id-generator'
import { RunId, ThreadId, TurnId } from '@systemfsoftware/agent/identifiers'
import { RunContextPreparationPassthrough } from '@systemfsoftware/agent/run-options'
import { ThreadHistory } from '@systemfsoftware/agent/thread-history'
import { Gherkin, Given, it, makeFeature, Then, When } from '@systemfsoftware/effect-gherkin-spec'
import * as Prompt from 'effect/ai/Prompt'
import * as Tool from 'effect/ai/Tool'
import * as Toolkit from 'effect/ai/Toolkit'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { chunk, finished, type Reply, standInModel, standInPeer, textOf, toolChunk } from './__fixtures__/stand-in-peer'
import type { ChatRequest } from './__fixtures__/stand-in-provider.schema'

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

const prose = (id: string, text: string): Reply => [
  chunk({ id, role: 'assistant', content: text }),
  finished({ id, reason: 'stop' }),
]

const toolTurn = (id: string, name: string, args: string): Reply => [
  toolChunk({ id, name, args }),
  finished({ id, reason: 'tool_calls' }),
]

const complete = toolTurn('final', 'complete', '{"answer":"done"}')

const seenBy = (request: typeof ChatRequest.Type, inspectReminder = false) => {
  const users = request.messages.flatMap((message) => (message.role === 'user' ? textOf(message.content) : []))
  return {
    narration: request.messages.flatMap((message) => (message.role === 'assistant' ? textOf(message.content) : [])),
    lastUserText: users.at(-1) ?? '',
    ...(inspectReminder ? { reminders: users.filter((text) => text === reminder).length } : {}),
  }
}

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
    const model = yield* standInModel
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

const Feature = makeFeature({ it })

Feature('A Run whose model answers in plain text while a completion Tool is required')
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
  })
