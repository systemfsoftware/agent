import * as Schema from 'effect/Schema'

/** The recorded form of a `CodeHostCallResult`. */
export const RecordedResult = Schema.Union([
  Schema.TaggedStruct('CodeHostCallSuccess', { value: Schema.Json }),
  Schema.TaggedStruct('CodeHostCallFailure', { error: Schema.Json }),
])

export type RecordedResult = typeof RecordedResult.Type

/** One call a paused program waits for. `id` is unique in its program and never used again. */
export const PausedCall = Schema.Struct({
  id: Schema.Natural,
  namespace: Schema.String,
  method: Schema.String,
  /** The argument as JSON text. */
  argument: Schema.String,
})

export type PausedCall = typeof PausedCall.Type

/** How far a call had come when it was last recorded. */
export const PausedCallState = Schema.Union([
  Schema.TaggedStruct('Pending', {}),
  Schema.TaggedStruct('Running', {}),
  Schema.TaggedStruct('Settled', { result: RecordedResult }),
])

export type PausedCallState = typeof PausedCallState.Type

/** A program that waits on the host, with every call it still waits for. */
export const PausedProgram = Schema.Struct({
  /** Names the engine build that made `image`. No other build can restore it. */
  engine: Schema.String,
  image: Schema.Uint8Array,
  /** What the executor counts across steps, such as logs and host calls. */
  progress: Schema.Json,
  calls: Schema.Array(Schema.Struct({ call: PausedCall, state: PausedCallState })),
  /** The host's own state, recorded in the same transactions as the program. */
  hostState: Schema.optionalKey(Schema.Json),
})

export type PausedProgram = typeof PausedProgram.Type

/** What a `ProgramStore` holds for one program. */
export const StoredProgram = Schema.Union([
  /** `restores` counts how often it was opened, this time included. */
  Schema.TaggedStruct('Paused', { program: PausedProgram, restores: Schema.Natural }),
  /** `outcome` is what the program answered, as `finish` received it. */
  Schema.TaggedStruct('Finished', { outcome: Schema.Json }),
])

export type StoredProgram = typeof StoredProgram.Type

/** The host could not record or read a program. */
export class ProgramStoreError extends Schema.TaggedError<ProgramStoreError, { readonly brand: unique symbol }>()(
  'ProgramStoreError',
  {
    message: Schema.String.check(Schema.isMaxLength(4_096)),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/** A paused program was made by another build of the engine, so it cannot continue. */
export class CodeEngineUpgradedError
  extends Schema.TaggedError<CodeEngineUpgradedError, { readonly brand: unique symbol }>()('CodeEngineUpgradedError', {
    message: Schema.String.check(Schema.isMaxLength(4_096)),
  })
{}
