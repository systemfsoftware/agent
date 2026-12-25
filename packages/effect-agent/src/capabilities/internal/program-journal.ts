import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'

import { CodeHostCallFailure } from '../../sandbox/CodeExecutor'
import type {
  CodeExecutionJournal,
  PausedCall,
  PausedCallState,
  PausedProgram,
  ProgramId,
  ProgramStore,
} from '../../sandbox/PausedProgram'

/** @internal */
export const MAX_PROGRAM_RESTORES = 5

const outcomeUncertain = ({ namespace, method }: PausedCall) =>
  CodeHostCallFailure.make({
    error: {
      _tag: 'CallOutcomeUncertain',
      message:
        `The host stopped while ${namespace}.${method} ran, so it may or may not have happened. It was not run again. Read what it changes before you call it again.`,
    },
  })

/** What a call becomes when its host stopped: `crashed` in `proofs/code-mode-core/Core.bend`. */
const afterCrash = (call: PausedCall, state: PausedCallState, repeatable: boolean): PausedCallState =>
  Match.valueTags(state, {
    Pending: (pending): PausedCallState => pending,
    Settled: (settled): PausedCallState => settled,
    Running: (): PausedCallState =>
      repeatable ? { _tag: 'Pending' } : { _tag: 'Settled', result: outcomeUncertain(call) },
  })

/** @internal */
export const journalOf = ({ store, program, stored, repeatable }: {
  readonly store: ProgramStore['Service']
  readonly program: ProgramId
  readonly stored: Option.Option<PausedProgram>
  readonly repeatable: (call: PausedCall) => boolean
}): CodeExecutionJournal['Service'] => ({
  restored: Option.map(stored, (paused) => ({
    ...paused,
    calls: paused.calls.map(({ call, state }) => ({ call, state: afterCrash(call, state, repeatable(call)) })),
  })),
  pause: (pause) => store.pause(program, pause),
  // After a crash a repeatable call that runs and one that waits are the same, so its start is not recorded.
  start: (call) => repeatable(call) ? Effect.void : store.start(program, call.id),
  settle: (settlement) => store.settle(program, settlement),
})
