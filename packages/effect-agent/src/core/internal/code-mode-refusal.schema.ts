import * as Schema from 'effect/Schema'

const CodeModeBoundaryRefusalEnvelope = Schema.TaggedStruct('CodeModeFailure', {
  boundaryRefusal: Schema.Literal(true),
})

const CodeModeBoundaryRefusalSettlement = Schema.Struct({
  isFailure: Schema.Literal(true),
  result: CodeModeBoundaryRefusalEnvelope,
})

/** @internal */
export const isCodeModeBoundaryRefusal = Schema.is(CodeModeBoundaryRefusalSettlement)
