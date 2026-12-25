import { PausedCall, RecordedResult } from '@systemfsoftware/agent/paused-program'
import * as Schema from 'effect/Schema'

/**
 * What a program's row says beside its memory and calls.
 * @internal
 */
export const ProgramText = Schema.fromJsonString(Schema.Union([
  Schema.TaggedStruct('Paused', { engine: Schema.String, progress: Schema.Json }),
  Schema.TaggedStruct('Finished', { outcome: Schema.Json }),
]))

/** @internal */
export const CallText = Schema.fromJsonString(PausedCall)

/** @internal */
export const ResultText = Schema.fromJsonString(RecordedResult)

/** @internal */
export const JsonText = Schema.fromJsonString(Schema.Json)
