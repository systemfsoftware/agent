import * as Schema from 'effect/Schema'

/** One attempt at the program of a Run. The object stops when `stopAt` starts for the first time. */
export const Pass = Schema.Struct({
  code: Schema.String,
  run: Schema.String,
  stopAt: Schema.optionalKey(Schema.String),
})
export type Pass = typeof Pass.Type

/** The passes one object makes in order. `upgrade` changes the recorded engine after the first. */
export const Scenario = Schema.Struct({ name: Schema.String, passes: Schema.Array(Pass), upgrade: Schema.Boolean })

export const LedgerTool = Schema.Literals(['ledger_read', 'ledger_put', 'ledger_pay', 'ledger_close'])
export const LedgerCall = Schema.Struct({ label: Schema.String })
export const ChangedNames = Schema.Array(Schema.String)

const PassResult = Schema.Struct({
  answer: Schema.Json,
  /** The state the host kept beside the program. */
  changed: Schema.Array(Schema.String),
})
export type PassResult = typeof PassResult.Type

export const Report = Schema.Struct({
  results: Schema.Array(Schema.Union([PassResult, Schema.Literal('stopped')])),
  starts: Schema.Record(Schema.String, Schema.Finite),
  recorded: Schema.Struct({ programs: Schema.Finite, parts: Schema.Finite }),
})
export type Report = typeof Report.Type

export const ScenarioText = Schema.fromJsonString(Scenario)
