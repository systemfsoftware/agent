import type { CodeExecutionHostService, CodeExecutorService } from '@systemfsoftware/agent/code-executor'
import { CodeExecutionHost, codeExecutionHost, CodeExecutor, codeExecutor } from '@systemfsoftware/agent/code-executor'
import * as CodeMode from '@systemfsoftware/agent/code-mode'
import type { ResumableCodeExecutor } from '@systemfsoftware/agent/paused-program'
import * as Tool from 'effect/ai/Tool'
import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import type { expectTypeOf as ExpectTypeOf } from 'vitest'

class ProgramState extends Context.Service<ProgramState, { readonly value: string }>()(
  'code-mode-program-services-test/ProgramState',
) {}

const NeedsProgramState = Tool.make('needs_program_state', {
  description: 'Read the state supplied to every program',
  parameters: Schema.Struct({}),
  success: Schema.String,
}).addDependency(ProgramState)

const defaultDefinition = CodeMode.make('default_code_mode', {
  description: 'default',
  tools: { example: { state: NeedsProgramState } },
})

const suppliedDefinition = CodeMode.make('supplied_code_mode', {
  description: 'supplied',
  tools: { example: { state: NeedsProgramState } },
  programServices: [ProgramState],
})

const resumableDefinition = CodeMode.resumable('resumable_code_mode', {
  description: 'resumable',
  tools: { example: { state: NeedsProgramState } },
  programServices: [ProgramState],
})

declare const expectTypeOf: typeof ExpectTypeOf

export const verifyProgramServicesLeaveHandlerRequirements = () => {
  type Supplied = Layer.Services<typeof suppliedDefinition.handlers>
  type Default = Layer.Services<typeof defaultDefinition.handlers>

  expectTypeOf<Extract<Supplied, ProgramState>>().toExtend<never>()
  expectTypeOf<Extract<Supplied, CodeExecutor<ProgramState>>>().not.toExtend<never>()
  expectTypeOf<Extract<Default, ProgramState>>().not.toExtend<never>()
  expectTypeOf<Extract<Default, CodeExecutor<never>>>().not.toExtend<never>()
  expectTypeOf<Extract<Supplied, CodeExecutor<never>>>().toExtend<never>()

  type Resumable = Layer.Services<typeof resumableDefinition.handlers>

  expectTypeOf<Extract<Resumable, ProgramState>>().toExtend<never>()
  expectTypeOf<Extract<Resumable, ResumableCodeExecutor<ProgramState>>>().not.toExtend<never>()
}

export const verifyUnprovidedProgramServiceIsRefused = () => {
  type DefaultServices = Layer.Services<typeof defaultDefinition.handlers>
  type ProvidedWithoutProgramService = Layer.Layer<
    Layer.Success<typeof defaultDefinition.handlers>,
    never,
    Exclude<DefaultServices, ProgramState>
  >

  expectTypeOf<typeof defaultDefinition.handlers>().not.toExtend<ProvidedWithoutProgramService>()

  type SuppliedServices = Layer.Services<typeof suppliedDefinition.handlers>
  type ProvidedByDefaultExecutor = Layer.Layer<
    Layer.Success<typeof suppliedDefinition.handlers>,
    never,
    Exclude<SuppliedServices, CodeExecutor<ProgramState>> | CodeExecutor<never>
  >

  expectTypeOf<typeof suppliedDefinition.handlers>().not.toExtend<ProvidedByDefaultExecutor>()
}

export const verifyExecutorDeclaresSuppliedServices = () => {
  const ProgramStateExecutor = codeExecutor<ProgramState>()
  const ProgramStateHost = codeExecutionHost<ProgramState>()

  expectTypeOf<typeof ProgramStateExecutor>().toExtend<CodeExecutor<ProgramState>>()
  expectTypeOf<typeof ProgramStateExecutor>().not.toExtend<CodeExecutor<never>>()
  expectTypeOf<typeof CodeExecutor>().not.toExtend<CodeExecutor<ProgramState>>()
  expectTypeOf<typeof ProgramStateHost>().toExtend<CodeExecutionHost<ProgramState>>()

  type HostCallServices = Effect.Services<ReturnType<CodeExecutionHostService<ProgramState>['call']>>
  type ExecuteServices = Effect.Services<ReturnType<CodeExecutorService<ProgramState>['execute']>>

  expectTypeOf<HostCallServices>().toExtend<ProgramState>()
  expectTypeOf<Extract<ExecuteServices, CodeExecutionHost<ProgramState>>>().not.toExtend<never>()
  expectTypeOf<Extract<ExecuteServices, ProgramState>>().toExtend<never>()
}
