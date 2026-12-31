import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type * as Option from 'effect/Option'
import type * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'

import type { RunId, ThreadId, ToolCallId } from '../core/Identifiers'
import type { CodeExecutionError, CodeExecutionHost, CodeExecutionRequest, CodeExecutionResult } from './CodeExecutor'
import type {
  CodeEngineUpgradedError,
  PausedCall,
  PausedProgram,
  ProgramStoreError,
  RecordedResult,
  StoredProgram,
} from './PausedProgram.schema'

export {
  CodeEngineUpgradedError,
  PausedCall,
  PausedCallState,
  PausedProgram,
  ProgramStoreError,
  RecordedResult,
  StoredProgram,
} from './PausedProgram.schema'

/** The Tool Call one program belongs to. */
export interface ProgramId {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly toolCallId: ToolCallId
}

/** One step of a program: its new image, the calls it added and the calls whose results it took. */
export interface ProgramPause {
  readonly engine: string
  readonly image: Uint8Array
  readonly progress: Schema.Json
  readonly added: ReadonlyArray<PausedCall>
  readonly delivered: ReadonlyArray<number>
  readonly hostState?: Schema.Json | undefined
}

export interface ProgramSettlement {
  readonly id: number
  readonly result: RecordedResult
  readonly hostState?: Schema.Json | undefined
}

/**
 * Host-owned storage for programs that wait. Each operation is one transaction and must be durable
 * before a later outside effect. `open` counts how often a paused program was restored. Hosts own
 * retention, and must keep a program at least until its Run settles.
 */
export class ProgramStore extends Context.Service<ProgramStore, {
  readonly open: (program: ProgramId) => Effect.Effect<Option.Option<StoredProgram>, ProgramStoreError>
  readonly pause: (program: ProgramId, pause: ProgramPause) => Effect.Effect<void, ProgramStoreError>
  readonly start: (program: ProgramId, call: number) => Effect.Effect<void, ProgramStoreError>
  readonly settle: (program: ProgramId, settlement: ProgramSettlement) => Effect.Effect<void, ProgramStoreError>
  /** Replaces the paused program with its answer. */
  readonly finish: (program: ProgramId, outcome: Schema.Json) => Effect.Effect<void, ProgramStoreError>
}>()('@effect-agent/sandbox/ProgramStore') {}

/**
 * The record of one program, given to a `ResumableCodeExecutor` for one pass. The executor must
 * `pause` before it starts a call, `start` before it runs one, and `settle` before it delivers a
 * result. A host with state of its own wraps this service and adds `hostState`.
 */
export class CodeExecutionJournal extends Context.Service<CodeExecutionJournal, {
  readonly restored: Option.Option<PausedProgram>
  readonly pause: (pause: ProgramPause) => Effect.Effect<void, ProgramStoreError>
  readonly start: (call: PausedCall) => Effect.Effect<void, ProgramStoreError>
  readonly settle: (settlement: ProgramSettlement) => Effect.Effect<void, ProgramStoreError>
}>()('@effect-agent/sandbox/CodeExecutionJournal') {}

export type ResumableExecutionError = CodeExecutionError | CodeEngineUpgradedError | ProgramStoreError

export interface ResumableCodeExecutorService<Services = never> {
  readonly execute: (
    request: CodeExecutionRequest,
  ) => Effect.Effect<
    CodeExecutionResult,
    ResumableExecutionError,
    Scope.Scope | CodeExecutionHost<Services> | CodeExecutionJournal
  >
}

/**
 * A `CodeExecutor` whose programs survive the host. It continues the program in
 * `CodeExecutionJournal.restored`, or starts the requested one when nothing is restored.
 * `Services` declares the services the executor supplies to every program.
 */
export interface ResumableCodeExecutor<Services = never>
  extends Context.Service<ResumableCodeExecutor<Services>, ResumableCodeExecutorService<Services>>
{}

const resumableCodeExecutorKey = '@effect-agent/sandbox/ResumableCodeExecutor'

export const resumableCodeExecutor = <Services = never>(): ResumableCodeExecutor<Services> =>
  Context.Service<ResumableCodeExecutor<Services>, ResumableCodeExecutorService<Services>>(resumableCodeExecutorKey)

const defaultResumableCodeExecutor: ResumableCodeExecutor<never> = resumableCodeExecutor()

export { defaultResumableCodeExecutor as ResumableCodeExecutor }
