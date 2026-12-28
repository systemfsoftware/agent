import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as Agent from '@systemfsoftware/agent/agent'
import { MissingCompletionPolicy, ReplyCorrectionPolicy } from '@systemfsoftware/agent/agent-policy'
import * as AgentRuntime from '@systemfsoftware/agent/agent-runtime'
import { IdGenerator } from '@systemfsoftware/agent/id-generator'
import { RunId, ThreadId, TurnId } from '@systemfsoftware/agent/identifiers'
import {
  isRecoverableModelError,
  type ReplyCorrectionObservation,
  replyCorrectionObserverLayer,
  RunContextPreparationPassthrough,
} from '@systemfsoftware/agent/run-options'
import { ThreadHistory } from '@systemfsoftware/agent/thread-history'
import { Gherkin, Given, it, makeFeature, Then, When } from '@systemfsoftware/effect-gherkin-spec'
import * as AiError from 'effect/ai/AiError'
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
    failureMode: 'return',
  }),
  Tool.make('complete', {
    parameters: Schema.Struct({ answer: Schema.String }),
    success: Schema.String,
    failureMode: 'return',
  }),
)

const advice = 'Write the file from inside a program.'
const reminder = 'Call complete to finish.'
const corrections = ReplyCorrectionPolicy.make({ limit: 5, unknownToolAdvice: advice })

const said = (text: string) => chunk({ id: 'reply', role: 'assistant', content: text })
const thought = (text: string) => chunk({ id: 'reply', role: 'assistant', reasoning_content: text })
const search = (id: string, query: string) => toolChunk({ id, name: 'search', args: `{"query":"${query}"}` })

const complete: Reply = [
  toolChunk({ id: 'final', name: 'complete', args: '{"answer":"done"}' }),
  finished({ id: 'final', reason: 'tool_calls' }),
]
const cutText: Reply = [said('Half of'), finished({ id: 'reply', reason: 'length' })]

const policyWith = (replyCorrection: ReplyCorrectionPolicy | undefined) => ({
  maxTurns: 12,
  maxToolCalls: 24,
  maxDuration: '30 seconds' as const,
  toolConcurrency: 1,
  modelRetries: 2,
  missingCompletion: MissingCompletionPolicy.make({ reminder, limit: 2 }),
  ...(replyCorrection === undefined ? {} : { replyCorrection }),
})

const toolAgent = (replyCorrection: ReplyCorrectionPolicy | undefined) =>
  Agent.make('tool-agent', {
    input: Schema.String,
    output: Schema.String,
    instructions: 'Work.',
    toolkit: tools,
    policy: policyWith(replyCorrection),
    completion: { tool: 'complete', project: ({ result }) => result },
  })

const textAgent = (replyCorrection: ReplyCorrectionPolicy | undefined) =>
  Agent.make('text-agent', {
    input: Schema.String,
    output: Schema.String,
    instructions: 'Work.',
    toolkit: tools,
    policy: policyWith(replyCorrection),
  })

/** What one request told the provider, after the person's own words. */
const told = ({ messages }: typeof ChatRequest.Type) => {
  const from = (role: string) => messages.filter((message) => message.role === role)
  const refused = from('tool').filter(({ content }) => !textOf(content).join('').includes('found '))

  return {
    narration: from('assistant').flatMap(({ content }) => textOf(content)).filter((text) => text !== ''),
    asked: from('user').slice(1).flatMap(({ content }) => textOf(content)),
    refused: refused.map(({ tool_call_id }) => tool_call_id),
    reasons: refused.flatMap(({ content }) => textOf(content)),
    results: from('tool').map(({ tool_call_id }) => tool_call_id),
  }
}

interface WalkOptions {
  readonly replyCorrection?: ReplyCorrectionPolicy | undefined
  readonly finishesWithText?: boolean
  readonly observe?: (observation: ReplyCorrectionObservation) => Effect.Effect<void>
  readonly resumedFrom?: Prompt.Prompt
}

const walked = Effect.fnUntraced(
  function*(replies: ReadonlyArray<Reply>, options: WalkOptions = {}) {
    const received = yield* standInPeer(replies)
    const model = yield* standInModel
    const ran: Array<string> = []
    const seen: Array<string> = []
    const observe = options.observe ??
      (({ consecutive, kind }) => Effect.sync(() => void seen.push(`${kind} ${consecutive}`)))
    const replyCorrection = 'replyCorrection' in options ? options.replyCorrection : corrections
    const agent = options.finishesWithText === true ? textAgent(replyCorrection) : toolAgent(replyCorrection)

    const resumed = options.resumedFrom === undefined ? {} : {
      history: options.resumedFrom,
      resumeUsage: {
        modelCalls: 1,
        committedTurns: 1,
        toolCalls: 0,
        inputTokens: 10,
        outputTokens: 5,
        lastInputTokens: 10,
        lastOutputTokens: 5,
        costMicrousd: 0,
        programmaticToolCalls: 0,
        consecutiveToolFailures: 0,
        finalizationUsed: false,
      },
    }

    const exit = yield* AgentRuntime.runUnknown(Agent.withModel(agent, model), 'go', resumed).pipe(
      Effect.provide([
        tools.toLayer({
          search: ({ query }) =>
            Effect.sync(() => {
              ran.push(query)

              return `found ${query}`
            }),
          complete: ({ answer }) => Effect.succeed(answer),
        }),
        replyCorrectionObserverLayer({ observe }),
        RunContextPreparationPassthrough,
        ThreadHistory.layer,
      ]),
      Effect.exit,
    )

    const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none()
    const requests = received.map(told)

    return {
      output: Exit.isSuccess(exit) ? exit.value.output : undefined,
      failure: Option.map(failure, (error) => error instanceof Error ? error.message : ''),
      recoverable: Option.exists(failure, (error) => AiError.isAiError(error) && isRecoverableModelError(error)),
      ran,
      kinds: seen,
      requests,
      second: requests[1] ?? { narration: [], asked: [], refused: [], reasons: [], results: [] },
    }
  },
  Effect.scoped,
  Effect.provide(NodeHttpServer.layerTest),
  Effect.orDie,
)

const identifiers = Layer.succeed(IdGenerator, {
  nextThreadId: Effect.sync(() => ThreadId.make(`unusable-reply-thread-${++threadSequence}`)),
  nextRunId: Effect.succeed(RunId.make('unusable-reply-run')),
  nextTurnId: Effect.succeed(TurnId.make('unusable-reply-turn')),
})

const loop = 'Wait, I should check the lake first. '

const dsml =
  '<｜DSML｜tool_calls><｜DSML｜invoke name="search"><｜DSML｜parameter name="query">Tahoe</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>'
const deepSeekTemplate =
  '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>search {"query":"Tahoe"}<｜tool▁call▁end｜><｜tool▁calls▁end｜>'
const hermes = '<tool_call>{"name":"search","arguments":{"query":"Tahoe"}}</tool_call>'
const glm = '<tool_call>search<arg_key>query</arg_key><arg_value>Tahoe</arg_value></tool_call>'
const miniMax =
  '<minimax:tool_call><invoke name="search"><parameter name="query">Tahoe</parameter></invoke></minimax:tool_call>'
const gemma = '<|tool_call>call:search{query:Tahoe}<tool_call|>'

/** Letters without a repeated passage. */
const passage = (length: number): string => {
  let value = 7

  return Array.from({ length }, () => {
    value = (value * 48_271) % 2_147_483_647

    return String.fromCharCode(97 + (value % 26))
  }).join('')
}

const Feature = makeFeature({ it })

Feature('A Run whose model sends a reply it cannot use')
  .live('each scenario drives the OpenAI-compatible client against a local stand-in provider')
  .withLayer(identifiers)
  .body(({ scenario, scenarioOutline }) => {
    scenarioOutline(
      'A complete call labelled <reason> runs, with a policy and without one',
      [{ reason: 'stop' }, { reason: 'content_filter' }, { reason: 'made_up' }],
      ({ reason }) =>
        Gherkin.Do.pipe(
          Given('a provider that labels one complete call that way')('replies', () =>
            Effect.succeed([[search('one', 'Tahoe'), finished({ id: 'one', reason })], complete])),
          When('a Run with the policy and a Run without it receive it')('runs', ({ replies }) =>
            Effect.all([walked(replies), walked(replies, { replyCorrection: undefined })])),
          Then('the call ran in both and nothing was corrected')(({ runs }, expect) =>
            expect(runs.map(({ kinds, output, ran }) => ({ kinds, output, ran }))).toEqual([
              { kinds: [], output: 'done', ran: ['Tahoe'] },
              { kinds: [], output: 'done', ran: ['Tahoe'] },
            ])
          ),
        ),
    )

    scenarioOutline(
      'A provider that sends <what> in every reply still has each call run once',
      [
        { what: 'one ID', id: 'call_0', seen: ['call_0-call', 'call_0-call_2', 'call_0-call_3'] },
        {
          what: 'the longest ID',
          id: 'x'.repeat(123),
          seen: [`${'x'.repeat(123)}-call`, `${'x'.repeat(120)}_2`, `${'x'.repeat(120)}_3`],
        },
      ],
      ({ id, seen }) =>
        Gherkin.Do.pipe(
          Given('three searches under that ID')('replies', () =>
            Effect.succeed([
              ...['Tahoe', 'Reno', 'Truckee'].map((query): Reply => [
                search(id, query),
                finished({ id, reason: 'tool_calls' }),
              ]),
              complete,
            ])),
          When('a Run receives them')('run', ({ replies }) => walked(replies)),
          Then('each ran once, and the provider sees an ID of its own on each result')(({ run }, expect) =>
            expect({ output: run.output, ran: run.ran, results: run.requests.at(-1)?.results }).toEqual({
              output: 'done',
              ran: ['Tahoe', 'Reno', 'Truckee'],
              results: seen,
            })
          ),
        ),
    )

    scenario(
      'Two calls whose returning IDs shorten to the same text still get an ID each',
      Gherkin.Do.pipe(
        Given('one reply with both calls, sent twice')('replies', () => {
          const [left, right] = ['a', 'b'].map((end) => `${'x'.repeat(122)}${end}`)
          const both = (queries: readonly [string, string]): Reply => [
            search(`${left}`, queries[0]),
            toolChunk({ id: `${right}`, index: 1, name: 'search', args: `{"query":"${queries[1]}"}` }),
            finished({ id: 'reply', reason: 'tool_calls' }),
          ]

          return Effect.succeed([both(['Tahoe', 'Reno']), both(['Truckee', 'Elko']), complete])
        }),
        When('a Run receives them')('run', ({ replies }) => walked(replies)),
        Then('all four ran, each under its own ID')(({ run }, expect) =>
          expect({ output: run.output, ran: run.ran, results: run.requests.at(-1)?.results }).toEqual({
            output: 'done',
            ran: ['Tahoe', 'Reno', 'Truckee', 'Elko'],
            results: [
              `${'x'.repeat(122)}a-call`,
              `${'x'.repeat(122)}b-call`,
              `${'x'.repeat(120)}_2`,
              `${'x'.repeat(120)}_3`,
            ],
          })
        ),
      ),
    )

    scenarioOutline(
      'Without a policy, <what> still fails the Run',
      [
        { what: 'text cut by the output limit', reply: cutText, recoverable: false },
        {
          what: 'a call at the output limit',
          reply: [search('one', 'Tahoe'), finished({ id: 'one', reason: 'length' })],
          recoverable: false,
        },
        {
          what: 'a call to an unknown Tool',
          reply: [
            toolChunk({ id: 'one', name: 'write_file', args: '{}' }),
            finished({ id: 'one', reason: 'tool_calls' }),
          ],
          recoverable: false,
        },
        {
          what: 'a call whose arguments were cut',
          reply: [
            toolChunk({ id: 'one', name: 'search', args: '{"query": "Ta' }),
            finished({ id: 'one', reason: 'length' }),
          ],
          recoverable: true,
        },
      ],
      ({ reply, recoverable }) =>
        Gherkin.Do.pipe(
          Given('an agent without the policy')('options', () => Effect.succeed({ replyCorrection: undefined })),
          When('the provider sends it')('run', ({ options }) => walked([reply, complete], options)),
          Then('the Run fails after that request, and only a provider error the policy answers is recoverable')((
            { run },
            expect,
          ) =>
            expect({
              requests: run.requests.length,
              failed: Option.isSome(run.failure),
              ran: run.ran,
              recoverable: run.recoverable,
            }).toEqual({ requests: 1, failed: true, ran: [], recoverable })
          ),
        ),
    )

    scenarioOutline(
      'With the policy, <what> runs nothing, says what was wrong and goes on',
      [
        {
          what: 'text cut by the output limit',
          reply: cutText,
          kinds: ['output-limit 1'],
          narration: ['Half of'],
          refused: [],
          says: 'in smaller pieces',
        },
        {
          what: 'reasoning cut by the output limit',
          reply: [thought('Let me think.'), finished({ id: 'reply', reason: 'length' })],
          kinds: ['reasoning-limit 1'],
          narration: [],
          refused: [],
          says: 'only the next step',
        },
        {
          what: 'two calls at the output limit',
          reply: [
            search('one', 'Tahoe'),
            toolChunk({ id: 'two', index: 1, name: 'search', args: '{"query":"Reno"}' }),
            finished({ id: 'two', reason: 'length' }),
          ],
          kinds: ['output-limit 1'],
          narration: [],
          refused: ['one-call', 'two-call'],
          says: 'none of its Tool Calls ran',
        },
        {
          what: 'a call to an unknown Tool',
          reply: [
            said('I will write it.'),
            toolChunk({ id: 'one', name: 'write_file', args: '{}' }),
            finished({ id: 'one', reason: 'tool_calls' }),
          ],
          kinds: ['unknown-tool 1'],
          narration: ['I will write it.'],
          refused: [],
          says:
            `write_file, which does not exist, so nothing in it ran. The Tools that exist are: search, complete. ${advice}`,
        },
        {
          what: 'an unknown call beside a known one',
          reply: [
            search('known', 'Tahoe'),
            toolChunk({ id: 'made-up', index: 1, name: 'write_file', args: '{}' }),
            finished({ id: 'made-up', reason: 'tool_calls' }),
          ],
          kinds: ['unknown-tool 1'],
          narration: [],
          refused: ['known-call'],
          says: 'nothing in it ran',
        },
        {
          what: 'reasoning that repeats a short passage',
          reply: [
            thought('A trip plan: '),
            ...Array.from({ length: 40 }, () => thought(loop)),
            finished({ id: 'reply', reason: 'stop' }),
          ],
          kinds: ['repeated-reasoning 1'],
          narration: [],
          refused: [],
          says: 'The last part before the repetition was: "A trip plan:"',
        },
        {
          what: 'reasoning that repeats a long passage one character at a time',
          reply: [
            thought('A trip plan: '),
            ...Array.from(passage(600).repeat(4), thought),
            finished({ id: 'reply', reason: 'stop' }),
          ],
          kinds: ['repeated-reasoning 1'],
          narration: [],
          refused: [],
          says: 'The last part before the repetition was: "A trip plan:"',
        },
        {
          what: 'reasoning that fills up with dashes',
          reply: [thought('A trip plan: '), thought('-'.repeat(1_400)), finished({ id: 'reply', reason: 'stop' })],
          kinds: ['repeated-reasoning 1'],
          narration: [],
          refused: [],
          says: 'The last part before the repetition was: "A trip plan:"',
        },
      ],
      ({ reply, kinds, narration, refused, says }) =>
        Gherkin.Do.pipe(
          Given('a provider that sends it and then completes')('replies', () => Effect.succeed([reply, complete])),
          When('the Run receives it')('run', ({ replies }) => walked(replies)),
          Then('one correction reaches the provider, and the Run completes')(({ run }, expect) =>
            expect({
              output: run.output,
              ran: run.ran,
              kinds: run.kinds,
              narration: run.second.narration,
              refused: run.second.refused,
              answers: [...run.second.asked, ...run.second.reasons].map((text) => text.includes(says)),
            }).toEqual({
              output: 'done',
              ran: [],
              kinds,
              narration,
              refused,
              answers: Array.from({ length: Math.max(1, refused.length) }, () => true),
            })
          ),
        ),
    )

    scenarioOutline(
      'Arguments that read <args> are answered with the place they stopped',
      [
        { args: '{"query": Tahoe}', place: 'failed at character 11,' },
        { args: "{'query': 1}", place: 'failed at character 2,' },
        { args: '{"query":1]', place: 'failed at character 11,' },
        { args: '{} {}', place: 'failed at character 4,' },
        { args: '{"query":"one\ntwo"}', place: 'failed at character 14,' },
        { args: '{"query":"unfinished', place: 'end after 20 characters' },
        { args: '{"query":tru', place: 'end after 12 characters' },
        { args: '{"query":1,', place: 'end after 11 characters' },
      ],
      ({ args, place }) =>
        Gherkin.Do.pipe(
          Given('a call with those arguments')('replies', () =>
            Effect.succeed([[
              toolChunk({ id: 'one', name: 'search', args }),
              finished({ id: 'one', reason: 'tool_calls' }),
            ], complete])),
          When('the Run receives it')('run', ({ replies }) => walked(replies)),
          Then('the correction names the place')(({ run }, expect) =>
            expect({
              kinds: run.kinds,
              named: run.second.asked.map((text) => text.includes(place)),
            }).toEqual({
              kinds: ['invalid-arguments 1'],
              named: [true],
            })
          ),
        ),
    )

    scenarioOutline(
      'A call written as text in the <family> form is removed and asked for again',
      [
        { family: 'DeepSeek', markup: dsml },
        { family: 'DeepSeek template', markup: deepSeekTemplate },
        { family: 'Hermes', markup: hermes },
        { family: 'GLM', markup: glm },
        { family: 'MiniMax', markup: miniMax },
        { family: 'Gemma', markup: gemma },
        { family: 'never closed', markup: '<tool_call>{"name":"search"\n"query"' },
      ],
      ({ markup }) =>
        Gherkin.Do.pipe(
          Given('prose around that call')('prose', () =>
            Effect.succeed(said(`Searching now.\n${markup}\n\nThen I will book.`))),
          When('the Run receives it alone and beside a real call')('runs', ({ prose }) =>
            Effect.all([
              walked([[prose, finished({ id: 'reply', reason: 'stop' })], complete]),
              walked([[prose, search('one', 'Tahoe'), finished({ id: 'one', reason: 'tool_calls' })], complete]),
            ])),
          Then('only the prose stays, and only the reply without a real call is corrected')(({ runs }, expect) =>
            expect(runs.map(({ kinds, ran, second }) => ({ kinds, ran, narration: second.narration }))).toEqual([
              { kinds: ['call-as-text 1'], ran: [], narration: ['Searching now.\n\nThen I will book.'] },
              { kinds: [], ran: ['Tahoe'], narration: ['Searching now.\n\nThen I will book.'] },
            ])
          ),
        ),
    )

    scenarioOutline(
      'The prose between two calls written as text in the <family> form stays',
      [
        { family: 'DeepSeek', markup: dsml },
        { family: 'DeepSeek template', markup: deepSeekTemplate },
        { family: 'Hermes', markup: hermes },
        { family: 'GLM', markup: glm },
        { family: 'MiniMax', markup: miniMax },
        { family: 'Gemma', markup: gemma },
      ],
      ({ markup }) =>
        Gherkin.Do.pipe(
          Given('a reply with prose between two such calls')('reply', () =>
            Effect.succeed([
              said(`First the lake.\n${markup}\nThe lake is open.\n${markup}\n\nThen I will book.`),
              finished({ id: 'reply', reason: 'stop' }),
            ])),
          When('the Run receives it')('run', ({ reply }) => walked([reply, complete])),
          Then('history keeps all of the prose and neither call')(({ run }, expect) =>
            expect({ kinds: run.kinds, narration: run.second.narration }).toEqual({
              kinds: ['call-as-text 1'],
              narration: ['First the lake.\n\nThe lake is open.\n\nThen I will book.'],
            })
          ),
        ),
    )

    scenarioOutline(
      'Text that holds <what> stays as it was written',
      [
        { what: 'a call in a fence', written: `Write this:\n\`\`\`xml\n${hermes}\n\`\`\`` },
        { what: 'a call in a code span', written: `Write \`${dsml}\` here.` },
        { what: 'a call in quotation marks', written: `It wrote “${gemma}”.` },
        { what: 'other angle brackets', written: 'Use <Button> when a < b, and <invoke> is a word.' },
        { what: 'the same words over and over', written: loop.repeat(40) },
      ],
      ({ written }) =>
        Gherkin.Do.pipe(
          Given('a reply with that text')('reply', () =>
            Effect.succeed([said(written), finished({ id: 'reply', reason: 'stop' })])),
          When('the Run receives it')('run', ({ reply }) =>
            walked([reply, complete])),
          Then('history keeps it and only the completion reminder follows')(({ run }, expect) =>
            expect({ kinds: run.kinds, narration: run.second.narration, asked: run.second.asked }).toEqual({
              kinds: [],
              narration: [written],
              asked: [reminder],
            })
          ),
        ),
    )

    scenarioOutline(
      'Reasoning that holds <what> is not a repetition',
      [
        { what: 'a short passage three times', held: `A plan: ${loop.repeat(3)}${passage(400)}` },
        { what: 'a long passage twice', held: `${passage(600).repeat(2)}${passage(300).toUpperCase()}` },
        { what: 'a rule of 900 dashes', held: `${'-'.repeat(900)}${passage(300)}` },
        {
          what: 'a list whose lines differ in their number',
          held: Array.from({ length: 60 }, (_, index) => `${index + 10}. Check the lake first.\n`).join(''),
        },
        { what: '100,000 characters that never repeat', held: passage(100_000) },
      ],
      ({ held }) =>
        Gherkin.Do.pipe(
          Given('that reasoning before a call')('reply', () =>
            Effect.succeed([thought(held), search('one', 'Tahoe'), finished({ id: 'one', reason: 'tool_calls' })])),
          When('the Run receives it')('run', ({ reply }) =>
            walked([reply, complete])),
          Then('the call runs')(({ run }, expect) =>
            expect({ kinds: run.kinds, ran: run.ran }).toEqual({ kinds: [], ran: ['Tahoe'] })
          ),
        ),
    )

    scenario(
      'An agent that finishes with text is asked for the whole answer again',
      Gherkin.Do.pipe(
        Given('an agent without a completion Tool')('options', () => Effect.succeed({ finishesWithText: true })),
        When('the provider cuts its answer once')(
          'run',
          ({ options }) =>
            walked([cutText, [said('"All of it."'), finished({ id: 'reply', reason: 'stop' })]], options),
        ),
        Then('the second, whole answer is the output')(({ run }, expect) =>
          expect({
            output: run.output,
            asked: run.second.asked.map((text) => text.includes('Send the whole answer again, shorter.')),
          }).toEqual({ output: 'All of it.', asked: [true] })
        ),
      ),
    )

    scenario(
      'A call with a wrong field is still answered by its schema',
      Gherkin.Do.pipe(
        Given('a call that names a field the Tool does not have')(
          'reply',
          () =>
            Effect.succeed([
              toolChunk({ id: 'one', name: 'search', args: '{"text":"Tahoe"}' }),
              finished({ id: 'one', reason: 'tool_calls' }),
            ]),
        ),
        When('the Run receives it')('run', ({ reply }) => walked([reply, complete])),
        Then('its result comes from the schema and nothing counts as a correction')(({ run }, expect) =>
          expect({ output: run.output, kinds: run.kinds, refused: run.second.refused }).toEqual({
            output: 'done',
            kinds: [],
            refused: ['one-call'],
          })
        ),
      ),
    )

    scenario(
      'The Run fails once corrections in a row pass the limit, and a call that runs starts the count again',
      Gherkin.Do.pipe(
        Given('a limit of two corrections')(
          'options',
          () => Effect.succeed({ replyCorrection: ReplyCorrectionPolicy.make({ limit: 2 }) }),
        ),
        When('three cut replies follow each other, or a call runs between them')('runs', ({ options }) =>
          Effect.all([
            walked([cutText, cutText, cutText, complete], options),
            walked(
              [
                cutText,
                cutText,
                [search('one', 'Tahoe'), finished({ id: 'one', reason: 'tool_calls' })],
                cutText,
                cutText,
                complete,
              ],
              options,
            ),
          ])),
        Then('only the first Run fails, and it names the kind')(({ runs: [failed, went] }, expect) =>
          expect({
            requests: failed.requests.length,
            named: Option.exists(failed.failure, (message) =>
              message.startsWith(
                'Model sent 3 replies in a row that could not be used, the last for output-limit:',
              )),
            output: went.output,
            kinds: went.kinds,
          }).toEqual({
            requests: 3,
            named: true,
            output: 'done',
            kinds: ['output-limit 1', 'output-limit 2', 'output-limit 1', 'output-limit 2'],
          })
        ),
      ),
    )

    scenario(
      'A resumed Run sends a committed correction once and keeps the count',
      Gherkin.Do.pipe(
        Given('the correction another Run was sent')(
          'correction',
          () => Effect.map(walked([cutText, complete]), ({ second }) => second.asked.join('')),
        ),
        When('a Run resumes after it under a limit of one, and is cut again')(
          'run',
          ({ correction }) =>
            walked([cutText, complete], {
              resumedFrom: Prompt.make([
                { role: 'user', content: 'go' },
                { role: 'assistant', content: 'Half of' },
                { role: 'user', content: correction },
              ]),
              replyCorrection: ReplyCorrectionPolicy.make({ limit: 1 }),
            }),
        ),
        Then('its one request holds one correction, and the next cut is over the limit')(({ run }, expect) =>
          expect({
            sent: run.requests.map(({ asked }) => asked.filter((text) => text.includes('smaller pieces')).length),
            named: Option.exists(run.failure, (message) => message.startsWith('Model sent 2 replies in a row')),
          }).toEqual({ sent: [1], named: true })
        ),
      ),
    )

    scenario(
      'An observer that throws does not fail the Run',
      Gherkin.Do.pipe(
        Given('an observer that throws')('options', () =>
          Effect.succeed<WalkOptions>({
            observe: () => {
              throw new Error('observer broke')
            },
          })),
        When('a reply is corrected')('run', ({ options }) => walked([cutText, complete], options)),
        Then('the Run completes')(({ run }, expect) => expect(run.output).toEqual('done')),
      ),
    )
  })
