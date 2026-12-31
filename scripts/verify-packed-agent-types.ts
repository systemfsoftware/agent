import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Console, Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { Command, Flag } from 'effect/cli'
import { ChildProcess } from 'effect/process'

class PackedAgentTypesInfrastructureError
  extends Schema.TaggedError<PackedAgentTypesInfrastructureError, { readonly brand: unique symbol }>()(
    'PackedAgentTypesInfrastructureError',
    {
      operation: Schema.String,
      cause: Schema.Defect(),
    },
  )
{
  override get message() {
    return `Packed agent types check could not ${this.operation}: ${String(this.cause)}`
  }
}

class PackedAgentTypesViolation
  extends Schema.TaggedError<PackedAgentTypesViolation, { readonly brand: unique symbol }>()(
    'PackedAgentTypesViolation',
    {
      details: Schema.Array(Schema.String),
    },
  )
{
  override get message() {
    return [
      'The packed @systemfsoftware/agent declaration surface is broken for consumers:',
      ...this.details.map((detail) => `\n${detail}`),
    ].join('')
  }
}

const consumerSource = `import { Context, type Effect } from 'effect'
import {
  CodeExecutionHost,
  CodeExecutor,
  CodeExecutorService,
  codeExecutionHost,
  codeExecutor,
} from '@systemfsoftware/agent/code-executor'
import {
  ResumableCodeExecutor,
  ResumableCodeExecutorService,
  resumableCodeExecutor,
} from '@systemfsoftware/agent/paused-program'

class ProgramService extends Context.Service<ProgramService, { readonly value: string }>()(
  'verify-packed-types/ProgramService',
) {}

class UnrelatedService extends Context.Service<UnrelatedService, { readonly value: string }>()(
  'verify-packed-types/UnrelatedService',
) {}

export type ExecutorDefault = CodeExecutor
export type ExecutorWithService = CodeExecutor<ProgramService>
export type HostDefault = CodeExecutionHost
export type HostWithService = CodeExecutionHost<ProgramService>
export type ResumableDefault = ResumableCodeExecutor
export type ResumableWithService = ResumableCodeExecutor<ProgramService>

export const executorDefault = CodeExecutor
export const executorWithService = codeExecutor<ProgramService>()
export const hostDefault = CodeExecutionHost
export const hostWithService = codeExecutionHost<ProgramService>()
export const resumableDefault = ResumableCodeExecutor
export const resumableWithService = resumableCodeExecutor<ProgramService>()

type IsAny<T> = 0 extends 1 & T ? true : false
type ExecuteRequirement<Execute> = Execute extends (
  ...args: never
) => Effect.Effect<infer _A, infer _E, infer R> ? R
  : { readonly error: 'execute is not a callable function' }
type ResumableRequirement<Services> = ExecuteRequirement<ResumableCodeExecutorService<Services>['execute']>
type CodeRequirement<Services> = ExecuteRequirement<CodeExecutorService<Services>['execute']>

export const resumableRequirementIsNotAny: IsAny<ResumableRequirement<ProgramService>> extends true ? never : true =
  true
export const codeRequirementIsNotAny: IsAny<CodeRequirement<ProgramService>> extends true ? never : true = true
export const defaultResumableRequirementIsNotAny: IsAny<ResumableRequirement<never>> extends true ? never : true =
  true
export const defaultCodeRequirementIsNotAny: IsAny<CodeRequirement<never>> extends true ? never : true = true

export const hostSatisfiesResumable: [CodeExecutionHost<ProgramService>] extends [
  ResumableRequirement<ProgramService>,
] ? true
  : never = true
export const hostSatisfiesCode: [CodeExecutionHost<ProgramService>] extends [CodeRequirement<ProgramService>] ? true
  : never = true
export const unrelatedHostRefusedByResumable: [CodeExecutionHost<UnrelatedService>] extends [
  ResumableRequirement<ProgramService>,
] ? never
  : true = true
export const unrelatedHostRefusedByCode: [CodeExecutionHost<UnrelatedService>] extends [
  CodeRequirement<ProgramService>,
] ? never
  : true = true
`

const consumerConfig = `{
  "compilerOptions": {
    "strict": true,
    "noEmit": true,
    "skipLibCheck": false,
    "target": "es2023",
    "module": "esnext",
    "moduleResolution": "bundler",
    "lib": ["ES2023", "DOM"]
  },
  "include": ["index.ts"]
}
`

const commandOutput = Effect.fn('verifyPackedAgentTypes.commandOutput')(function*(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  const child = yield* ChildProcess.make(command, args, { cwd, stderr: 'pipe', stdout: 'pipe' })
  const [output, exitCode] = yield* Effect.all([
    Stream.mkString(Stream.decodeText(child.all)),
    child.exitCode,
  ])

  return { output: output.trim(), exitCode }
})

const ownDiagnostic = (line: string, consumerDirectory: string): boolean => {
  const match = /^(.*)\(\d+,\d+\): error TS\d+: /.exec(line)
  if (match?.[1] === undefined) return false

  const file = match[1].replaceAll('\\', '/')

  if (file === 'index.ts') return true
  if (file.endsWith('/index.ts') && file.startsWith(consumerDirectory.replaceAll('\\', '/'))) return true
  return file.includes('@systemfsoftware/agent') || file.includes('@systemfsoftware+agent')
}

export const verifyPackedAgentTypes = Effect.fn('verifyPackedAgentTypes')(function*(
  tarball: string,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = yield* path.fromFileUrl(new URL(import.meta.url))
  const repositoryRoot = path.resolve(path.dirname(file), '..')
  const tarballPath = path.resolve(tarball)
  const consumerDirectory = yield* fs.makeTempDirectoryScoped()
  const effectPath = path.join(repositoryRoot, 'node_modules', 'effect')
  const tscPath = path.join(repositoryRoot, 'node_modules', '.bin', 'tsc')

  const manifest = {
    name: 'agent-packed-types-consumer',
    private: true,
    type: 'module',
    dependencies: {
      '@systemfsoftware/agent': `file:${tarballPath}`,
      effect: `link:${effectPath}`,
    },
  }

  yield* fs.writeFileString(
    path.join(consumerDirectory, 'package.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  )
  yield* fs.writeFileString(path.join(consumerDirectory, 'index.ts'), consumerSource)
  yield* fs.writeFileString(path.join(consumerDirectory, 'tsconfig.json'), consumerConfig)

  const install = yield* commandOutput(
    'pnpm',
    ['install', '--ignore-scripts', '--offline', '--no-frozen-lockfile'],
    consumerDirectory,
  )

  if (install.exitCode !== 0) {
    return yield* PackedAgentTypesInfrastructureError.make({
      operation: `install ${tarballPath}`,
      cause: install.output,
    })
  }

  const typecheck = yield* commandOutput(
    tscPath,
    ['--pretty', 'false', '-p', path.join(consumerDirectory, 'tsconfig.json')],
    consumerDirectory,
  )
  const diagnostics = typecheck.output.split('\n').filter((line) => line.includes(': error TS'))
  const ownDiagnostics = diagnostics.filter((line) => ownDiagnostic(line, consumerDirectory))
  const otherDiagnostics = diagnostics.filter((line) => !ownDiagnostic(line, consumerDirectory))

  if (otherDiagnostics.length > 0) {
    yield* Console.log(
      `Packed agent types check ignored diagnostics outside @systemfsoftware/agent:\n${otherDiagnostics.join('\n')}`,
    )
  }
  if (ownDiagnostics.length > 0) {
    return yield* PackedAgentTypesViolation.make({ details: ownDiagnostics })
  }
  if (typecheck.exitCode !== 0 && diagnostics.length === 0) {
    return yield* PackedAgentTypesInfrastructureError.make({
      operation: `typecheck the packed consumer for ${tarballPath}`,
      cause: typecheck.output,
    })
  }

  yield* Console.log(`Packed agent types verified for ${path.basename(tarballPath)}.`)
})

const command = Command.make(
  'verify-packed-agent-types',
  {
    tarball: Flag.String('tarball').pipe(
      Flag.withDescription('Path to the packed @systemfsoftware/agent tarball'),
    ),
  },
  ({ tarball }) =>
    verifyPackedAgentTypes(tarball).pipe(
      Effect.tapError((error) => Console.error(error.message)),
    ),
).pipe(Command.withDescription('Typecheck a consumer of the packed @systemfsoftware/agent package'))

if (import.meta.main) {
  NodeRuntime.runMain(
    command.pipe(
      Command.run({ version: '1.0.0' }),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
    { disableErrorReporting: true },
  )
}
