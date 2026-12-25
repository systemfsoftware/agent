/** @internal */
export const codeExecutorGuestSource = String.raw`
import fs from 'node:fs'

const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const limits = config.limits

const MAX_LOG_LINES = 4096
const MAX_LOG_LINE_CHARACTERS = 16000
const MAX_THROWN_CHARACTERS = 4000

const utf8 = (text) => new TextEncoder().encode(text).byteLength

const safeText = (value) => {
  try {
    if (value instanceof Error) return (value.name + ': ' + value.message).slice(0, MAX_THROWN_CHARACTERS)
    if (typeof value === 'string') return value.slice(0, MAX_THROWN_CHARACTERS)
    const encoded = JSON.stringify(value)
    return (encoded === undefined ? String(value) : encoded).slice(0, MAX_THROWN_CHARACTERS)
  } catch {
    return '[unserializable value]'
  }
}

const safeJson = (value) => {
  try {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) return safeText(value)
    if (encoded.length <= MAX_THROWN_CHARACTERS) return JSON.parse(encoded)
    return safeText(value)
  } catch {
    return safeText(value)
  }
}

const logs = []
let logBytes = 0
let fatal = null

const boundedLogs = () => logs.slice(0, MAX_LOG_LINES)

const writeLog = (...values) => {
  const joined = values.map(safeText).join(' ')
  const line = joined.length > MAX_LOG_LINE_CHARACTERS ? joined.slice(0, MAX_LOG_LINE_CHARACTERS - 1) + '…' : joined
  const bytes = utf8(line)
  if (logs.length >= MAX_LOG_LINES || logBytes + bytes > limits.maxLogBytes) {
    fatal = fatal ?? { t: 'log-limit', observed: logBytes + bytes, logs: boundedLogs() }
    throw new Error('code executor log limit exceeded')
  }
  logs.push(line)
  logBytes += bytes
}

let outbox = Promise.resolve()

const emit = (message, done) => {
  const text = JSON.stringify(message) + '\n'

  outbox = outbox.then(() => Bun.write(Bun.stdout, text))
  if (done !== undefined) outbox = outbox.then(done)
}

const finish = (message) => {
  emit(message, () => process.exit(0))
}

const pending = new Map()
let nextId = 1
let buffer = ''

const receive = (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message === null || typeof message !== 'object' || message.t !== 'response') return
  const entry = pending.get(message.id)
  if (entry === undefined) return
  pending.delete(message.id)
  if (message.ok) {
    entry.resolve(message.value)
    return
  }
  const error = message.error
  if (error !== null && typeof error === 'object') {
    try {
      Object.defineProperty(error, Symbol.toPrimitive, { value: () => JSON.stringify(error) })
    } catch {}
  }
  entry.reject(error)
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (line !== '') receive(line)
    index = buffer.indexOf('\n')
  }
})

const call = (namespace, method, argument) => new Promise((resolve, reject) => {
  if (fatal !== null) {
    reject(new Error('the pass is closing'))
    return
  }
  let encoded
  try {
    encoded = JSON.stringify(argument)
  } catch {
    encoded = undefined
  }
  if (encoded === undefined) {
    reject(new TypeError('host call arguments must be JSON values'))
    return
  }
  const id = nextId
  nextId += 1
  pending.set(id, { resolve, reject })
  emit({ t: 'call', id, namespace, method, argument: JSON.parse(encoded) })
})

const namespaces = {}
for (const namespace of config.namespaces) {
  const methods = {}
  for (const method of namespace.methods) {
    methods[method] = (argument = {}) => call(namespace.name, method, argument)
  }
  namespaces[namespace.name] = methods
}

const consoleShim = { log: writeLog, info: writeLog, warn: writeLog, error: writeLog, debug: writeLog }

emit({ t: 'ready' })

const classify = (thrown, evaluation) => ({
  t: 'failed',
  reason: evaluation || thrown instanceof Error ? 'threw' : 'rejected',
  thrown: safeJson(thrown),
  message: safeText(thrown),
  logs: boundedLogs(),
})

const run = async () => {
  let factory
  try {
    factory = new Function(
      'console',
      ...config.namespaces.map((namespace) => namespace.name),
      '"use strict";\nreturn (' + config.source + ');',
    )
  } catch (error) {
    finish({ t: 'source-invalid', message: safeText(error), logs: boundedLogs() })
    return
  }
  let candidate
  try {
    candidate = factory(consoleShim, ...config.namespaces.map((namespace) => namespaces[namespace.name]))
  } catch (error) {
    finish(fatal ?? classify(error, true))
    return
  }
  if (typeof candidate !== 'function') {
    finish({ t: 'source-not-a-function', actual: typeof candidate, logs: boundedLogs() })
    return
  }
  let value
  try {
    value = await candidate()
  } catch (error) {
    finish(fatal ?? classify(error, false))
    return
  }
  if (fatal !== null) {
    finish(fatal)
    return
  }
  let encoded
  try {
    encoded = JSON.stringify(value === undefined ? null : value)
  } catch {
    encoded = undefined
  }
  if (encoded === undefined) {
    finish({
      t: 'failed',
      reason: 'non-json-result',
      thrown: null,
      message: 'The program must return a JSON value',
      logs: boundedLogs(),
    })
    return
  }
  const resultBytes = utf8(encoded)
  if (resultBytes > limits.maxResultBytes) {
    finish({ t: 'result-limit', observed: resultBytes, logs: boundedLogs() })
    return
  }
  finish({
    t: 'completed',
    value: JSON.parse(encoded),
    logs: boundedLogs(),
    logBytes,
    resultBytes,
  })
}

run()
`
