import * as Schema from 'effect/Schema'

export const ToolCallDelta = Schema.Struct({
  index: Schema.Finite,
  id: Schema.String,
  type: Schema.Literal('function'),
  function: Schema.Struct({ name: Schema.String, arguments: Schema.String }),
})

export const Delta = Schema.Struct({
  role: Schema.optionalKey(Schema.Literal('assistant')),
  content: Schema.optionalKey(Schema.String),
  reasoning_content: Schema.optionalKey(Schema.String),
  tool_calls: ToolCallDelta.pipe(Schema.Array, Schema.optionalKey),
})

export const Chunk = Schema.Struct({
  id: Schema.String,
  object: Schema.Literal('chat.completion.chunk'),
  created: Schema.Finite,
  model: Schema.String,
  choices: Schema.Array(Schema.Struct({
    index: Schema.Finite,
    delta: Delta,
    finish_reason: Schema.NullOr(Schema.String),
  })),
  usage: Schema.optionalKey(Schema.Struct({
    prompt_tokens: Schema.Finite,
    completion_tokens: Schema.Finite,
    total_tokens: Schema.Finite,
  })),
})

export const ChunkText = Schema.fromJsonString(Chunk)

export const Content = Schema.NullOr(Schema.Union([
  Schema.String,
  Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })),
]))

export const ChatRequest = Schema.Struct({
  messages: Schema.Array(Schema.Struct({
    role: Schema.String,
    content: Schema.optionalKey(Content),
    tool_call_id: Schema.optionalKey(Schema.String),
  })),
})

export const ChatRequestText = Schema.fromJsonString(ChatRequest)
