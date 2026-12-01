import * as Schema from 'effect/Schema'

const CodeModeBoundaryRefusalEnvelope = Schema.TaggedStruct('CodeModeFailure', {
  boundaryRefusal: Schema.Literal(true),
})

/** @internal */
export const isCodeModeBoundaryRefusal = Schema.is(CodeModeBoundaryRefusalEnvelope)
