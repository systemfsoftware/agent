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
import * as LanguageModel from 'effect/ai/LanguageModel'
import * as Model from 'effect/ai/Model'
import * as Prompt from 'effect/ai/Prompt'
import type * as Response from 'effect/ai/Response'
import * as Tool from 'effect/ai/Tool'
import * as Toolkit from 'effect/ai/Toolkit'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'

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

type Part = Response.StreamPartEncoded
type Reply = ReadonlyArray<Part | AiError.AiError>

const finish = (reason: Response.FinishReason): Part => ({
  type: 'finish',
  reason,
  usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } },
})

const call = (id: string, name: string, params: Schema.Json): Part => ({ type: 'tool-call', id, name, params })
const search = (id: string, query: string): Part => call(id, 'search', { query })

const text = (value: string): ReadonlyArray<Part> => [
  { type: 'text-start', id: 'answer' },
  { type: 'text-delta', id: 'answer', delta: value },
  { type: 'text-end', id: 'answer' },
]

const reasoning = (...deltas: ReadonlyArray<string>): ReadonlyArray<Part> => [
  { type: 'reasoning-start', id: 'thought' },
  ...deltas.map((delta): Part => ({ type: 'reasoning-delta', id: 'thought', delta })),
  { type: 'reasoning-end', id: 'thought' },
]

const openArguments = (args: string): ReadonlyArray<Part> => [
  { type: 'tool-params-start', id: 'one', name: 'search' },
  { type: 'tool-params-delta', id: 'one', delta: args },
]

/** What a provider adapter sends for arguments that are not JSON: the call, with its arguments still open. */
const brokenArguments = (
  args: string,
): Reply => [...openArguments(args), call('one', 'search', {}), finish('tool-calls')]

const providerError = (reason: AiError.AiErrorReason): AiError.AiError =>
  AiError.make({ module: 'ScriptedModel', method: 'streamText', reason })

const cutArguments = providerError(
  AiError.ToolParameterValidationError.make({ toolName: 'search', description: 'cut off' }),
)

const complete: Reply = [call('final', 'complete', { answer: 'done' }), finish('tool-calls')]

const scriptedModel = (replies: ReadonlyArray<Reply>) => {
  const prompts: Array<Prompt.Prompt> = []

  const model = Model.make(
    'scripted',
    'model-a',
    Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () => Effect.succeed([]),
        streamText: (request) => {
          const reply = replies[Math.min(prompts.length, replies.length - 1)] ?? []

          prompts.push(request.prompt)

          return Stream.fromIterable(reply).pipe(
            Stream.mapEffect((part) => AiError.isAiError(part) ? Effect.fail(part) : Effect.succeed(part)),
          )
        },
      }),
    ),
  )

  return { model, prompts }
}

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

const messageText = (message: Prompt.Message): string =>
  typeof message.content === 'string'
    ? message.content
    : message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')

const reported = Schema.is(Schema.Struct({ message: Schema.String }))

const failedResults = (request: Prompt.Prompt) =>
  request.content
    .flatMap((message) => (message.role === 'tool' ? message.content : []))
    .flatMap((part) => (part.type === 'tool-result' && part.isFailure ? [part] : []))

const heard = (request: Prompt.Prompt) => ({
  narration: request.content.filter(({ role }) => role === 'assistant').map(messageText).filter((said) => said !== ''),
  asked: request.content.filter(({ role }) => role === 'user').slice(1).map(messageText),
  refused: failedResults(request).map(({ id }) => id),
  reasons: failedResults(request).flatMap(({ result }) => (reported(result) ? [result.message] : [])),
})

interface WalkOptions {
  readonly replyCorrection?: ReplyCorrectionPolicy | undefined
  readonly finishesWithText?: boolean
  readonly observe?: (observation: ReplyCorrectionObservation) => Effect.Effect<void>
  readonly resumedFrom?: Prompt.Prompt
}

const walked = Effect.fnUntraced(function*(replies: ReadonlyArray<Reply>, options: WalkOptions = {}) {
  const { model, prompts } = scriptedModel(replies)
  const ran: Array<string> = []
  const seen: Array<ReplyCorrectionObservation> = []
  const observe = options.observe ?? ((observation) => Effect.sync(() => void seen.push(observation)))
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

  return {
    output: Exit.isSuccess(exit) ? exit.value.output : undefined,
    failure: Exit.isFailure(exit)
      ? exit.cause.pipe(
        Cause.findErrorOption,
        Option.map((error) => error instanceof Error ? error.message : ''),
        Option.getOrUndefined,
      )
      : undefined,
    ran,
    seen,
    kinds: seen.map(({ kind, consecutive }) => `${kind} ${consecutive}`),
    prompts,
    second: heard(prompts[1] ?? Prompt.empty),
  }
})

const identifiers = Layer.succeed(IdGenerator, {
  nextThreadId: Effect.sync(() => ThreadId.make(`unusable-reply-thread-${++threadSequence}`)),
  nextRunId: Effect.succeed(RunId.make('unusable-reply-run')),
  nextTurnId: Effect.succeed(TurnId.make('unusable-reply-turn')),
})

const cutText: Reply = [...text('Half of'), finish('length')]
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
  .live('a Run measures its own time limit against the real clock')
  .withLayer(identifiers)
  .body(({ scenario, scenarioOutline }) => {
    scenarioOutline(
      'A complete call labelled <reason> runs, with a policy and without one',
      [{ reason: 'stop' }, { reason: 'other' }, { reason: 'unknown' }, { reason: 'error' }] as const,
      ({ reason }) =>
        Gherkin.Do.pipe(
          Given('a reply that holds one complete call')('replies', () =>
            Effect.succeed([[search('one', 'Tahoe'), finish(reason)], complete])),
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
      'Without a policy, <what> still fails the Run',
      [
        { what: 'text cut by the output limit', reply: cutText },
        { what: 'reasoning cut by the output limit', reply: [...reasoning('Let me think.'), finish('length')] },
        { what: 'a call at the output limit', reply: [search('one', 'Tahoe'), finish('length')] },
        { what: 'a call whose arguments were cut', reply: [...openArguments('{"query": "Ta'), cutArguments] },
        { what: 'a call to an unknown Tool', reply: [call('one', 'write_file', {}), finish('tool-calls')] },
        { what: 'a call with broken arguments', reply: brokenArguments('{"query": Tahoe}') },
      ],
      ({ reply }) =>
        Gherkin.Do.pipe(
          Given('an agent without the policy')('options', () => Effect.succeed({ replyCorrection: undefined })),
          When('the model sends it')('run', ({ options }) => walked([reply, complete], options)),
          Then('the Run fails after that one request')(({ run }, expect) =>
            expect({ asked: run.prompts.length, failed: run.failure !== undefined, ran: run.ran }).toEqual({
              asked: 1,
              failed: true,
              ran: [],
            })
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
          reply: [...reasoning('Let me think.'), finish('length')],
          kinds: ['reasoning-limit 1'],
          narration: [],
          refused: [],
          says: 'only the next step',
        },
        {
          what: 'two calls at the output limit',
          reply: [search('one', 'Tahoe'), search('two', 'Reno'), finish('length')],
          kinds: ['output-limit 1'],
          narration: [],
          refused: ['one', 'two'],
          says: 'none of its Tool Calls ran',
        },
        {
          what: 'a call whose arguments were cut',
          reply: [...openArguments('{"query": "Ta'), cutArguments],
          kinds: ['invalid-arguments 1'],
          narration: [],
          refused: [],
          says: 'The arguments of search are not valid JSON: they end after 13 characters with',
        },
        {
          what: 'a call to an unknown Tool',
          reply: [...text('I will write it.'), call('one', 'write_file', {}), finish('tool-calls')],
          kinds: ['unknown-tool 1'],
          narration: ['I will write it.'],
          refused: [],
          says:
            `write_file, which does not exist, so nothing in it ran. The Tools that exist are: search, complete. ${advice}`,
        },
        {
          what: 'a call to an unknown Tool whose arguments were streamed',
          reply: [
            { type: 'tool-params-start', id: 'one', name: 'write_file' },
            { type: 'tool-params-delta', id: 'one', delta: '{"path":"a"}' },
            { type: 'tool-params-end', id: 'one' },
            call('one', 'write_file', { path: 'a' }),
            finish('tool-calls'),
          ],
          kinds: ['unknown-tool 1'],
          narration: [],
          refused: [],
          says: 'write_file, which does not exist',
        },
        {
          what: 'broken arguments beside a sound call streamed at the same time',
          reply: [
            ...openArguments('{"query": Tahoe}'),
            { type: 'tool-params-start', id: 'two', name: 'search' },
            { type: 'tool-params-delta', id: 'two', delta: '{"query":"Reno"}' },
            call('one', 'search', {}),
            { type: 'tool-params-end', id: 'two' },
            search('two', 'Reno'),
            finish('tool-calls'),
          ],
          kinds: ['invalid-arguments 1'],
          narration: [],
          refused: ['one', 'two'],
          says: 'failed at character 11,',
        },
        {
          what: 'an unknown call beside a known one',
          reply: [search('known', 'Tahoe'), call('made-up', 'write_file', {}), finish('tool-calls')],
          kinds: ['unknown-tool 1'],
          narration: [],
          refused: ['known'],
          says: 'nothing in it ran',
        },
        {
          what: 'repeated reasoning after a complete call',
          reply: [search('early', 'Tahoe'), ...reasoning('A trip plan: ', ...Array.from({ length: 40 }, () => loop))],
          kinds: ['repeated-reasoning 1'],
          narration: [],
          refused: ['early'],
          says: 'The last part before the repetition was: "A trip plan:"',
        },
        {
          what: 'reasoning that repeats a long passage one character at a time',
          reply: reasoning('A trip plan: ', ...Array.from(passage(600).repeat(4))),
          kinds: ['repeated-reasoning 1'],
          narration: [],
          refused: [],
          says: 'The last part before the repetition was: "A trip plan:"',
        },
        {
          what: 'reasoning that fills up with dashes',
          reply: reasoning('A trip plan: ', '-'.repeat(1_400)),
          kinds: ['repeated-reasoning 1'],
          narration: [],
          refused: [],
          says: 'The last part before the repetition was: "A trip plan:"',
        },
      ],
      ({ reply, kinds, narration, refused, says }) =>
        Gherkin.Do.pipe(
          Given('a model that sends it and then completes')('replies', () => Effect.succeed([reply, complete])),
          When('the Run receives it')('run', ({ replies }) => walked(replies)),
          Then('one correction answers it, and the Run completes')(({ run }, expect) =>
            expect({
              output: run.output,
              ran: run.ran,
              kinds: run.kinds,
              narration: run.second.narration,
              refused: run.second.refused,
              answers: [...run.second.asked, ...run.second.reasons].map((said) => said.includes(says)),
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
        { args: ' ', place: 'they were empty' },
      ],
      ({ args, place }) =>
        Gherkin.Do.pipe(
          Given('a call with those arguments')('replies', () => Effect.succeed([brokenArguments(args), complete])),
          When('the Run receives it')('run', ({ replies }) => walked(replies)),
          Then('its result names the place')(({ run }, expect) =>
            expect({ kinds: run.kinds, named: run.second.reasons.map((said) => said.includes(place)) }).toEqual({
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
          Given('prose around that call')('reply', () =>
            Effect.succeed<Reply>([...text(`Searching now.\n${markup}\n\nThen I will book.`), finish('stop')])),
          When('the Run receives it alone and beside a real call')('runs', ({ reply }) =>
            Effect.all([walked([reply, complete]), walked([[search('one', 'Tahoe'), ...reply], complete])])),
          Then('only the prose stays, and only the reply without a real call is corrected')(({ runs }, expect) =>
            expect(runs.map(({ kinds, ran, second }) => ({ kinds, ran, narration: second.narration }))).toEqual([
              { kinds: ['call-as-text 1'], ran: [], narration: ['Searching now.\n\nThen I will book.'] },
              { kinds: [], ran: ['Tahoe'], narration: ['Searching now.\n\nThen I will book.'] },
            ])
          ),
        ),
    )

    scenarioOutline(
      'Text that holds <what> stays as it was written',
      [
        { what: 'a call in a fence', said: `Write this:\n\`\`\`xml\n${hermes}\n\`\`\`` },
        { what: 'a call in a code span', said: `Write \`${dsml}\` here.` },
        { what: 'a call in quotation marks', said: `It wrote “${gemma}”.` },
        { what: 'other angle brackets', said: 'Use <Button> when a < b, and <invoke> is a word.' },
        { what: 'the same words over and over', said: loop.repeat(40) },
      ],
      ({ said }) =>
        Gherkin.Do.pipe(
          Given('a reply with that text')('reply', () => Effect.succeed<Reply>([...text(said), finish('stop')])),
          When('the Run receives it')('run', ({ reply }) => walked([reply, complete])),
          Then('history keeps it and only the completion reminder follows')(({ run }, expect) =>
            expect({ kinds: run.kinds, narration: run.second.narration, asked: run.second.asked }).toEqual({
              kinds: [],
              narration: [said],
              asked: [reminder],
            })
          ),
        ),
    )

    scenarioOutline(
      'Reasoning that holds <what> is not a repetition',
      [
        { what: 'a short passage three times', thought: `A plan: ${loop.repeat(3)}${passage(400)}` },
        { what: 'a long passage twice', thought: `${passage(600).repeat(2)}${passage(300).toUpperCase()}` },
        { what: 'a rule of 900 dashes', thought: `${'-'.repeat(900)}${passage(300)}` },
        {
          what: 'a list whose lines differ in their number',
          thought: Array.from({ length: 60 }, (_, index) => `${index + 10}. Check the lake first.\n`).join(''),
        },
        { what: '100,000 characters that never repeat', thought: passage(100_000) },
      ],
      ({ thought }) =>
        Gherkin.Do.pipe(
          Given('that reasoning before a call')('reply', () =>
            Effect.succeed<Reply>([...reasoning(thought), search('one', 'Tahoe'), finish('tool-calls')])),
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
        When('its answer is cut once')(
          'run',
          ({ options }) => walked([cutText, [...text('"All of it."'), finish('stop')]], options),
        ),
        Then('the second, whole answer is the output')(({ run }, expect) =>
          expect({
            output: run.output,
            asked: run.second.asked.map((said) => said.includes('Send the whole answer again, shorter.')),
          }).toEqual({ output: 'All of it.', asked: [true] })
        ),
      ),
    )

    scenario(
      'A call with a wrong field is still answered by its schema',
      Gherkin.Do.pipe(
        Given('a call that names a field the Tool does not have')(
          'reply',
          () => Effect.succeed<Reply>([call('one', 'search', { text: 'Tahoe' }), finish('tool-calls')]),
        ),
        When('the Run receives it')('run', ({ reply }) => walked([reply, complete])),
        Then('its result comes from the schema and nothing counts as a correction')(({ run }, expect) =>
          expect({ output: run.output, kinds: run.kinds, refused: run.second.refused }).toEqual({
            output: 'done',
            kinds: [],
            refused: ['one'],
          })
        ),
      ),
    )

    scenario(
      'Any other provider error after content still fails the Run',
      Gherkin.Do.pipe(
        Given('an error that is not about cut arguments')(
          'error',
          () => AiError.InvalidOutputError.make({ description: 'not a tool call' }).pipe(providerError, Effect.succeed),
        ),
        When('it follows open arguments')(
          'run',
          ({ error }) => walked([[...openArguments('{"query"'), error], complete]),
        ),
        Then('the Run fails, and only cut arguments count as recoverable')(({ error, run }, expect) =>
          expect({
            asked: run.prompts.length,
            failure: run.failure === error.message,
            recoverable: [isRecoverableModelError(error), isRecoverableModelError(cutArguments)],
          }).toEqual({ asked: 1, failure: true, recoverable: [false, true] })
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
              [cutText, cutText, [search('one', 'Tahoe'), finish('tool-calls')], cutText, cutText, complete],
              options,
            ),
          ])),
        Then('only the first Run fails, and it names the kind')(({ runs: [failed, went] }, expect) =>
          expect({
            asked: failed.prompts.length,
            named: failed.failure?.startsWith(
              'Model sent 3 replies in a row that could not be used, the last for output-limit:',
            ),
            output: went.output,
            kinds: went.kinds,
          }).toEqual({
            asked: 3,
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
        Given('a history that ends with a correction')(
          'history',
          () =>
            Effect.map(
              walked([cutText, complete]),
              ({ prompts }) => Prompt.fromMessages((prompts[1] ?? Prompt.empty).content.slice(1)),
            ),
        ),
        When('the Run resumes under a limit of one and is cut again')(
          'run',
          ({ history }) =>
            walked([cutText, complete], {
              resumedFrom: history,
              replyCorrection: ReplyCorrectionPolicy.make({ limit: 1 }),
            }),
        ),
        Then('the first request holds one correction, and the next one is over the limit')(({ run }, expect) =>
          expect({
            sent: run.prompts.map((prompt) =>
              heard(prompt).asked.filter((said) => said.includes('smaller pieces')).length
            ),
            named: run.failure?.startsWith('Model sent 2 replies in a row'),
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
