import * as Schema from 'effect/Schema'

const NormalizedProgram = Schema.TaggedStruct('Normalized', { moduleSource: Schema.String })
const InvalidProgram = Schema.TaggedStruct('Invalid', { message: Schema.String })
const CodeModeProgramSchema = Schema.Union([NormalizedProgram, InvalidProgram])

export type CodeModeProgram = typeof CodeModeProgramSchema.Type
