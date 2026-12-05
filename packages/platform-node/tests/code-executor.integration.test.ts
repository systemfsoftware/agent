import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import {
  microVmCodeExecutorLayer,
  type MicroVmCodeExecutorOptions,
} from '@systemfsoftware/agent-platform-node/node-code-executor'
import {
  CodeExecutionHost,
  CodeExecutionLimits,
  CodeExecutionRequest,
  CodeExecutor,
} from '@systemfsoftware/agent/code-executor'
import { NetworkDisabled } from '@systemfsoftware/agent/sandbox'
import { Gherkin, it, makeFeature, Then, When } from '@systemfsoftware/effect-gherkin-spec'
import * as Config from 'effect/Config'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'

import {
  FilesystemObservation,
  IdentityObservation,
  LibraryObservation,
  NetworkObservation,
} from './__fixtures__/code-executor.schema'

const host: CodeExecutionHost['Service'] = {
  call: () => Effect.die('this pass makes no host call'),
}

const limits = CodeExecutionLimits.make({
  maxSourceBytes: 64 * 1024,
  maxWallTime: Duration.seconds(30),
  maxLogBytes: 16 * 1024,
  maxResultBytes: 64 * 1024,
  maxHostCalls: 8,
  maxHostCallArgumentBytes: 16 * 1024,
  maxHostCallResultBytes: 32 * 1024,
})

const runProgram = (
  source: string,
  options: MicroVmCodeExecutorOptions = {},
): Effect.Effect<Schema.Json, import('@systemfsoftware/agent/code-executor').CodeExecutionError> =>
  Effect.gen(function*() {
    const executor = yield* CodeExecutor
    const result = yield* executor.execute(
      CodeExecutionRequest.make({
        language: 'javascript',
        source,
        namespaces: [],
        network: NetworkDisabled.make(),
        limits,
      }),
    ).pipe(Effect.provideService(CodeExecutionHost, CodeExecutionHost.of(host)))

    return result.value
  }).pipe(
    Effect.scoped,
    Effect.provide(microVmCodeExecutorLayer(options)),
  )

const runObserved = <S extends Schema.Top>(
  schema: S,
  source: string,
  options: MicroVmCodeExecutorOptions = {},
) =>
  runProgram(source, options).pipe(
    Effect.flatMap((value) => Schema.decodeEffect(schema)(value)),
  )

const withPinnedLibrary = <A, E, R>(
  use: (mount: { readonly host: string; readonly guest: string }) => Effect.Effect<A, E, R>,
): Effect.Effect<
  A,
  E | import('effect/PlatformError').PlatformError,
  R | Scope.Scope | FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'agent-code-executor-library-' })
    const pinned = path.join(directory, 'pinned.js')

    yield* fs.chmod(directory, 0o755)
    yield* fs.writeFileString(pinned, "export const pinned = 'v1'\n", { mode: 0o444 })
    yield* fs.chmod(pinned, 0o444)

    return yield* use({ host: directory, guest: '/opt/libraries/pinned' })
  })

const Feature = makeFeature({ it })

Feature('Executing generated JavaScript in the Node CodeExecutor', { timeout: 300_000 })
  .live('each pass boots a real microVM and waits on its guest process')
  .withLayer(Layer.merge(NodeFileSystem.layer, NodePath.layer))
  .body(({ scenario }) => {
    scenario(
      'A generated program has no network interface and cannot reach the network',
      Gherkin.Do.pipe(
        When('a program lists its interfaces and tries to fetch an address')('observed', () =>
          runObserved(
            NetworkObservation,
            'async () => {\n' +
              "  const os = await import('node:os')\n" +
              "  const nonLoopback = Object.keys(os.networkInterfaces()).filter((name) => name !== 'lo')\n" +
              '  let fetchFailed = false\n' +
              "  try { await fetch('http://1.1.1.1', { signal: AbortSignal.timeout(5000) }) } catch { fetchFailed = true }\n" +
              '  return { nonLoopback, fetchFailed }\n' +
              '}',
          )),
        Then('the observation shows only loopback and a refused request')((scope, expect) =>
          expect(scope.observed).toEqual({ nonLoopback: [], fetchFailed: true })
        ),
      ),
    )

    scenario(
      'The guest root is read-only and the scratch directory is the only writable place',
      Gherkin.Do.pipe(
        When('a program probes the root mount and writes to several paths')('observed', () =>
          runObserved(
            FilesystemObservation,
            'async () => {\n' +
              "  const fs = await import('node:fs')\n" +
              "  const probe = (path) => { try { fs.writeFileSync(path, 'x'); return 'wrote' } catch (error) { return error.code ?? 'error' } }\n" +
              "  const root = fs.readFileSync('/proc/mounts', 'utf8').split('\\n').find((line) => line.split(' ')[1] === '/') ?? ''\n" +
              '  return {\n' +
              "    rootOptions: (root.split(' ')[3] ?? '').split(',')[0],\n" +
              "    etc: probe('/etc/code-executor-probe'),\n" +
              "    tmp: probe('/tmp/code-executor-probe'),\n" +
              "    shm: probe('/dev/shm/code-executor-probe'),\n" +
              "    scratch: probe('/scratch/code-executor-probe'),\n" +
              '    cwd: process.cwd(),\n' +
              '  }\n' +
              '}',
          )),
        Then('the root and shared memory are read-only while scratch accepts writes')((scope, expect) =>
          expect(scope.observed).toEqual({
            rootOptions: 'ro',
            etc: 'EROFS',
            tmp: 'EROFS',
            shm: 'EROFS',
            scratch: 'wrote',
            cwd: '/scratch',
          })
        ),
      ),
    )

    scenario(
      'The guest runs as an unprivileged user with no host environment',
      Gherkin.Do.pipe(
        When('a program reports its identity and environment')('observed', () =>
          Effect.gen(function*() {
            const hostPath = yield* Config.String('PATH').parse(ConfigProvider.fromEnv())
            const guest = yield* runObserved(
              IdentityObservation,
              'async () => ({\n' +
                '  uid: process.getuid(),\n' +
                '  gid: process.getgid(),\n' +
                '  home: process.env.HOME ?? null,\n' +
                '  tmpdir: process.env.TMPDIR ?? null,\n' +
                "  path: process.env.PATH ?? '',\n" +
                '})',
            )

            return { ...guest, hostPath }
          })),
        Then('the identity is unprivileged and the host PATH is absent')((scope, expect) =>
          expect({
            uid: scope.observed.uid,
            gid: scope.observed.gid,
            home: scope.observed.home,
            tmpdir: scope.observed.tmpdir,
            hostPathVisible: scope.observed.path === scope.observed.hostPath,
          }).toEqual({
            uid: 65_534,
            gid: 65_534,
            home: '/scratch',
            tmpdir: '/scratch',
            hostPathVisible: false,
          })
        ),
      ),
    )

    scenario(
      'A pinned library directory mounts read-only',
      Gherkin.Do.pipe(
        When('a program reads the pinned file and tries to add one beside it')(
          'observed',
          () =>
            withPinnedLibrary((mount) =>
              runObserved(
                LibraryObservation,
                'async () => {\n' +
                  "  const fs = await import('node:fs')\n" +
                  "  const read = fs.readFileSync('/opt/libraries/pinned/pinned.js', 'utf8')\n" +
                  '  let write\n' +
                  "  try { fs.writeFileSync('/opt/libraries/pinned/added.js', 'x'); write = 'wrote' } catch (error) { write = error.code ?? 'error' }\n" +
                  '  return { read, write }\n' +
                  '}',
                { readOnlyMounts: [mount] },
              )
            ),
        ),
        Then('the pinned file is readable and the directory refuses writes')((scope, expect) =>
          expect(scope.observed).toEqual({
            read: "export const pinned = 'v1'\n",
            write: 'EROFS',
          })
        ),
      ),
    )
  })
