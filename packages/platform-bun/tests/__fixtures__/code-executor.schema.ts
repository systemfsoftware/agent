import * as Schema from 'effect/Schema'

export const NetworkObservation = Schema.Struct({
  nonLoopback: Schema.Array(Schema.String),
  fetchFailed: Schema.Boolean,
})

export const FilesystemObservation = Schema.Struct({
  rootOptions: Schema.String,
  etc: Schema.String,
  tmp: Schema.String,
  shm: Schema.String,
  scratch: Schema.String,
  cwd: Schema.String,
})

export const IdentityObservation = Schema.Struct({
  uid: Schema.Natural,
  gid: Schema.Natural,
  home: Schema.NullOr(Schema.String),
  tmpdir: Schema.NullOr(Schema.String),
  path: Schema.String,
})

export const LibraryObservation = Schema.Struct({
  read: Schema.String,
  write: Schema.String,
})
