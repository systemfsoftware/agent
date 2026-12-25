import {
  type PausedCallState,
  type ProgramId,
  ProgramStore,
  ProgramStoreError,
  type StoredProgram,
} from '@systemfsoftware/agent/paused-program'
import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

import { CallText, JsonText, ProgramText, ResultText } from './internal/program-rows.schema'

/** The part of a SQLite-backed Durable Object's storage used here. */
export type ProgramStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>

/** SQLite in a Durable Object stores at most 2 MB in one value. */
const MAX_PART_BYTES = 1024 * 1024

const recoded = (bytes: Uint8Array<ArrayBuffer>, stream: CompressionStream | DecompressionStream) =>
  new Response(new Blob([bytes]).stream().pipeThrough(stream)).bytes()

const packed = (bytes: Uint8Array) => recoded(Uint8Array.from(bytes), new CompressionStream('gzip'))
const unpacked = (bytes: Uint8Array<ArrayBuffer>) => recoded(bytes, new DecompressionStream('gzip'))

const attempt = <A>(message: string, run: () => A | Promise<A>): Effect.Effect<A, ProgramStoreError> =>
  Effect.tryPromise({
    try: async () => run(),
    catch: (cause) => ProgramStoreError.make({ message, cause }),
  })

const packedAs = <S extends Schema.Encoder<string>>(schema: S, value: S['Type']) =>
  Schema.encodeEffect(schema)(value).pipe(
    Effect.orDie,
    Effect.flatMap((text) => attempt('A record cannot be compressed', () => packed(new TextEncoder().encode(text)))),
  )

const unreadable = <E>(cause: E) => ProgramStoreError.make({ message: 'The recorded program cannot be read', cause })

const readAs = <A>(schema: Schema.Codec<A, string>, text: string) =>
  Schema.decodeEffect(schema)(text).pipe(Effect.mapError(unreadable))

const unpackedAs = <A>(schema: Schema.Codec<A, string>, bytes: Uint8Array<ArrayBuffer>) =>
  attempt('A record cannot be decompressed', () => unpacked(bytes)).pipe(
    Effect.flatMap((whole) => readAs(schema, new TextDecoder().decode(whole))),
  )

const joined = (parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  const whole = new Uint8Array(parts.reduce((total, { byteLength }) => total + byteLength, 0))

  parts.reduce((written, part) => {
    whole.set(part, written)

    return written + part.byteLength
  }, 0)

  return whole
}

interface ProgramRow extends Record<string, SqlStorageValue> {
  readonly stored: string
  readonly restores: number
}

const IMAGE = 'image'
const HOST_STATE = 'host'
const resultOf = (call: number) => `result:${call}`

/**
 * Programs that wait, in the SQLite database of the Durable Object that runs them. Each operation is
 * one transaction, and the platform holds outside effects until it is on disk. A program's memory and
 * results are compressed. Opening a Run's first program removes the programs of earlier Runs in its
 * Thread; a finished program keeps only its answer.
 */
export const layer = (storage: ProgramStorage): Layer.Layer<ProgramStore> =>
  Layer.sync(ProgramStore, () => {
    const { sql } = storage

    const key = ({ threadId, runId, toolCallId }: ProgramId) =>
      [threadId, runId, toolCallId].map(encodeURIComponent).join('/')

    const inTransaction = (message: string, run: () => void) =>
      attempt(message, () => {
        storage.transactionSync(run)
      })

    const prepare = attempt('The program tables cannot be made', () => {
      storage.transactionSync(() => {
        sql.exec(`CREATE TABLE IF NOT EXISTS code_programs (
          program TEXT PRIMARY KEY, thread TEXT NOT NULL, run TEXT NOT NULL,
          stored TEXT NOT NULL, restores INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`)
        sql.exec(`CREATE TABLE IF NOT EXISTS code_program_calls (
          program TEXT NOT NULL, call INTEGER NOT NULL, request TEXT NOT NULL,
          state TEXT NOT NULL, PRIMARY KEY (program, call)) WITHOUT ROWID`)
        sql.exec(`CREATE TABLE IF NOT EXISTS code_program_parts (
          program TEXT NOT NULL, name TEXT NOT NULL, part INTEGER NOT NULL,
          bytes BLOB NOT NULL, PRIMARY KEY (program, name, part))`)
      })
    })

    const removeParts = (program: string, name: string) => {
      sql.exec('DELETE FROM code_program_parts WHERE program = ? AND name = ?', program, name)
    }

    const writeParts = (program: string, name: string, bytes: Uint8Array) => {
      removeParts(program, name)
      for (let part = 0; part * MAX_PART_BYTES < bytes.byteLength; part += 1) {
        sql.exec(
          'INSERT INTO code_program_parts (program, name, part, bytes) VALUES (?, ?, ?, ?)',
          program,
          name,
          part,
          bytes.slice(part * MAX_PART_BYTES, (part + 1) * MAX_PART_BYTES),
        )
      }
    }

    const readParts = (program: string, name: string) =>
      Option.liftPredicate(
        sql.exec<{ bytes: ArrayBuffer }>(
          'SELECT bytes FROM code_program_parts WHERE program = ? AND name = ? ORDER BY part',
          program,
          name,
        ).toArray(),
        Arr.isReadonlyArrayNonEmpty,
      ).pipe(Option.map((rows) => joined(rows.map(({ bytes }) => new Uint8Array(bytes)))))

    const removeEarlierRuns = ({ threadId, runId }: ProgramId) => {
      for (const table of ['code_program_calls', 'code_program_parts']) {
        sql.exec(
          `DELETE FROM ${table} WHERE program IN (SELECT program FROM code_programs WHERE thread = ? AND run <> ?)`,
          threadId,
          runId,
        )
      }
      sql.exec('DELETE FROM code_programs WHERE thread = ? AND run <> ?', threadId, runId)
    }

    const readState = (
      program: string,
      call: number,
      state: string,
    ): Effect.Effect<PausedCallState, ProgramStoreError> =>
      Match.value(state).pipe(
        Match.when('Pending', () => Effect.succeed({ _tag: 'Pending' } as const)),
        Match.when('Running', () => Effect.succeed({ _tag: 'Running' } as const)),
        Match.orElse(() =>
          Effect.fromOption(readParts(program, resultOf(call))).pipe(
            Effect.mapError(unreadable),
            Effect.flatMap((bytes) => unpackedAs(ResultText, bytes)),
            Effect.map((result) => ({ _tag: 'Settled', result }) as const),
          )
        ),
      )

    const readCalls = (program: string) =>
      Effect.forEach(
        sql.exec<{ call: number; request: string; state: string }>(
          'SELECT call, request, state FROM code_program_calls WHERE program = ? ORDER BY call',
          program,
        ).toArray(),
        ({ call, request, state }) =>
          Effect.all({ call: readAs(CallText, request), state: readState(program, call, state) }),
      )

    const readPaused = Effect.fnUntraced(
      function*(program: string, restores: number, { engine, progress }: {
        readonly engine: string
        readonly progress: Schema.Json
      }) {
        // First, so a restore that stops the host is counted too.
        yield* attempt('The restore of a program was not recorded', () => {
          sql.exec('UPDATE code_programs SET restores = restores + 1 WHERE program = ?', program)
        })

        const memory = yield* Effect.fromOption(readParts(program, IMAGE)).pipe(Effect.mapError(unreadable))
        const hostState = yield* Effect.transposeOption(
          Option.map(readParts(program, HOST_STATE), (bytes) => unpackedAs(JsonText, bytes)),
        )

        return {
          _tag: 'Paused' as const,
          restores: restores + 1,
          program: {
            engine,
            progress,
            image: yield* attempt('The memory of a program cannot be read', () => unpacked(memory)),
            calls: yield* readCalls(program),
            ...Option.match(hostState, { onNone: () => ({}), onSome: (held) => ({ hostState: held }) }),
          },
        }
      },
    )

    const readProgram = (
      program: string,
      { stored, restores }: ProgramRow,
    ): Effect.Effect<StoredProgram, ProgramStoreError> =>
      Effect.flatMap(readAs(ProgramText, stored), (known) =>
        Match.valueTags(known, {
          Finished: (finished) => Effect.succeed(finished),
          Paused: (paused) => readPaused(program, restores, paused),
        }))

    const open = Effect.fnUntraced(function*(id: ProgramId) {
      const program = key(id)
      const row = Arr.head(
        sql.exec<ProgramRow>('SELECT stored, restores FROM code_programs WHERE program = ?', program).toArray(),
      )

      if (Option.isSome(row)) return Option.some(yield* readProgram(program, row.value))
      yield* inTransaction('The programs of earlier Runs were not removed', () => removeEarlierRuns(id))

      return Option.none<StoredProgram>()
    })

    const removeCall = (program: string, call: number) => {
      sql.exec('DELETE FROM code_program_calls WHERE program = ? AND call = ?', program, call)
      removeParts(program, resultOf(call))
    }

    const addCall = (program: string, { id, request }: { readonly id: number; readonly request: string }) => {
      sql.exec(
        "INSERT INTO code_program_calls (program, call, request, state) VALUES (?, ?, ?, 'Pending')",
        program,
        id,
        request,
      )
    }

    const packedHostState = (hostState: Schema.Json | undefined) =>
      Effect.transposeOption(Option.map(Option.fromUndefinedOr(hostState), (held) => packedAs(JsonText, held)))

    const writeHostState = (program: string, held: Option.Option<Uint8Array>) => {
      if (Option.isSome(held)) writeParts(program, HOST_STATE, held.value)
    }

    const writeProgram = (id: ProgramId, stored: string) => {
      sql.exec(
        `INSERT INTO code_programs (program, thread, run, stored) VALUES (?, ?, ?, ?)
         ON CONFLICT (program) DO UPDATE SET stored = excluded.stored`,
        key(id),
        id.threadId,
        id.runId,
        stored,
      )
    }

    return ProgramStore.of({
      open: (id) => Effect.andThen(prepare, open(id)),
      pause: Effect.fnUntraced(function*(id, { engine, image, progress, added, delivered, hostState }) {
        const program = key(id)
        const stored = yield* Schema.encodeEffect(ProgramText)({ _tag: 'Paused', engine, progress }).pipe(Effect.orDie)
        const memory = yield* attempt('The memory of a program cannot be compressed', () => packed(image))
        const held = yield* packedHostState(hostState)
        const calls = yield* Effect.forEach(added, (call) =>
          Effect.map(Effect.orDie(Schema.encodeEffect(CallText)(call)), (request) => ({ id: call.id, request })))

        yield* inTransaction('The program was not recorded', () => {
          writeProgram(id, stored)
          writeParts(program, IMAGE, memory)
          writeHostState(program, held)
          delivered.forEach((call) =>
            removeCall(program, call)
          )
          calls.forEach((call) => addCall(program, call))
        })
      }),
      start: (id, call) =>
        inTransaction('The start of a call was not recorded', () => {
          sql.exec("UPDATE code_program_calls SET state = 'Running' WHERE program = ? AND call = ?", key(id), call)
        }),
      settle: Effect.fnUntraced(function*(id, { id: call, result, hostState }) {
        const program = key(id)
        const payload = yield* packedAs(ResultText, result)
        const held = yield* packedHostState(hostState)

        yield* inTransaction('The result of a call was not recorded', () => {
          sql.exec("UPDATE code_program_calls SET state = 'Settled' WHERE program = ? AND call = ?", program, call)
          writeParts(program, resultOf(call), payload)
          writeHostState(program, held)
        })
      }),
      finish: Effect.fnUntraced(function*(id, outcome) {
        const program = key(id)
        const stored = yield* Schema.encodeEffect(ProgramText)({ _tag: 'Finished', outcome }).pipe(Effect.orDie)

        yield* inTransaction('The answer of a program was not recorded', () => {
          writeProgram(id, stored)
          sql.exec('DELETE FROM code_program_calls WHERE program = ?', program)
          sql.exec('DELETE FROM code_program_parts WHERE program = ?', program)
        })
      }),
    })
  })
