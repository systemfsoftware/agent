/** @internal */
export const programSideRuntimeSource = String.raw`((call, log, hostIsAsking) => {
  const { parse, stringify } = JSON;
  const Settling = Promise;
  const pending = Object.create(null);
  const text = (value) => {
    try {
      if (value instanceof Error) return (value.name + ': ' + value.message).slice(0, 4000);
      if (typeof value === 'string') return value;
      return stringify(value) ?? String(value);
    } catch { return '[unserializable value]' }
  };
  const json = (value) => {
    try {
      const encoded = stringify(value);
      if (encoded !== undefined && encoded.length <= 4000) return parse(encoded);
    } catch {}
    return text(value).slice(0, 4000);
  };
  const write = (...values) => { log(values.map(text).join(' ')) };
  globalThis.console = { debug: write, error: write, info: write, log: write, warn: write };
  let lines = [];
  const failingLine = (cause) => {
    const position = cause instanceof Error ? /program\.js:(\d+)/.exec(cause.stack) : null;
    const line = position === null ? undefined : lines[position[1] - 1];
    return line === undefined ? '' : '\n  at line ' + position[1] + ': ' + line.trim().slice(0, 300);
  };
  const machine = {
    outcome: undefined,
    define(names) {
      for (const { name, methods } of parse(names)) {
        globalThis[name] = Object.fromEntries(methods.map((method) => [method, async (argument) => {
          let encoded;
          try { encoded = stringify(argument === undefined ? {} : argument) } catch {}
          if (encoded === undefined) throw new TypeError('host call arguments must be JSON values');
          const id = call(name, method, encoded);
          return new Settling((resolve, reject) => { pending[id] = { resolve, reject } });
        }]));
      }
    },
    settle(id, succeeded, payload) {
      const { resolve, reject } = pending[id];
      delete pending[id];
      const value = parse(payload);
      if (succeeded) return resolve(value);
      if (value !== null && typeof value === 'object') {
        Object.defineProperty(value, Symbol.toPrimitive, { value: () => payload });
      }
      reject(value);
    },
    run(program, source) {
      lines = source.split('\n');
      const failed = (cause) => {
        machine.outcome = stringify({
          _tag: 'program-failed',
          reason: cause instanceof Error ? 'threw' : 'rejected',
          thrown: json(cause),
          message: text(cause).slice(0, 4000) + failingLine(cause),
        });
      };
      const finished = (value) => {
        let encoded;
        try { encoded = stringify(value === undefined ? null : value) } catch {}
        machine.outcome = stringify(encoded === undefined
          ? { _tag: 'program-failed', reason: 'non-json-result', thrown: null, message: 'The program must return a JSON value' }
          : { _tag: 'completed', text: encoded });
      };
      (async () => program())().then(finished, failed);
    },
  };
  Object.defineProperty(globalThis, Symbol.for('codeMode'), { get: () => hostIsAsking() ? machine : undefined });
})`

/** @internal */
export const codeInterpreterGuestSource = String.raw`
import { WorkerEntrypoint } from 'cloudflare:workers'
import { JSException, QuickJS } from 'quickjs-wasi'
import wasm from './quickjs.wasm'

const CALL = 'codeMode.call'
const LOG = 'codeMode.log'
const HOST_IS_ASKING = 'codeMode.hostIsAsking'
const MAX_LOG_LINES = 4096
const MAX_LOG_LINE = 16000
const MAX_TEXT = 4000

const encoder = new TextEncoder()
const byteLength = (text) => encoder.encode(text).byteLength
const describe = (cause) =>
  (cause instanceof Error ? cause.name + ': ' + cause.message : String(cause)).slice(0, MAX_TEXT)

class Machine {
  constructor(limits, progress) {
    this.limits = limits
    this.progress = progress
    this.calls = []
    this.refused = undefined
    this.asking = false
  }

  static async start(limits) {
    const machine = new Machine(limits, { logs: [], logBytes: 0, hostCalls: 0, interruptPolls: 0 })
    const vm = machine.vm = await QuickJS.create(machine.options())
    using prelude = vm.evalCode(PROGRAM_SIDE_RUNTIME, 'prelude.js')
    using call = vm.newFunction(CALL, (...args) => machine.call(...args))
    using log = vm.newFunction(LOG, (line) => machine.log(line.toString()))
    using hostIsAsking = vm.newFunction(HOST_IS_ASKING, () => machine.hostIsAsking())
    vm.callFunction(prelude, vm.undefined, call, log, hostIsAsking).dispose()
    return machine
  }

  static async restore(image, limits, progress) {
    const machine = new Machine(limits, progress)
    const vm = machine.vm = await QuickJS.restore(QuickJS.deserializeSnapshot(image), machine.options())
    vm.registerHostCallback(CALL, (...args) => machine.call(...args))
    vm.registerHostCallback(LOG, (line) => machine.log(line.toString()))
    vm.registerHostCallback(HOST_IS_ASKING, () => machine.hostIsAsking())
    return machine
  }

  options() {
    return {
      wasm,
      memoryLimit: this.limits.memoryBytes,
      interruptHandler: () => {
        this.progress.interruptPolls += 1
        return this.refused !== undefined || this.progress.interruptPolls > this.limits.maxInterruptPolls
      },
    }
  }

  refuse(refused) {
    this.refused ??= refused
    throw new Error('code-mode ' + refused._tag + ' exceeded')
  }

  call(namespace, method, encoded) {
    if (this.progress.hostCalls >= this.limits.maxHostCalls) this.refuse({ _tag: 'host-call-limit' })
    const argument = encoded.toString()
    const observed = byteLength(argument)
    if (observed > this.limits.maxHostCallArgumentBytes) this.refuse({ _tag: 'argument-limit', observed })
    const id = this.progress.hostCalls
    this.progress.hostCalls += 1
    this.calls.push({ id, namespace: namespace.toString(), method: method.toString(), argument })
    return this.vm.newNumber(id)
  }

  log(joined) {
    const line = joined.length > MAX_LOG_LINE ? joined.slice(0, MAX_LOG_LINE - 1) + '…' : joined
    const observed = this.progress.logBytes + byteLength(line)
    if (this.progress.logs.length >= MAX_LOG_LINES || observed > this.limits.maxLogBytes) {
      this.refuse({ _tag: 'log-limit', observed })
    }
    this.progress.logs.push(line)
    this.progress.logBytes = observed
    return this.vm.undefined
  }

  hostIsAsking() {
    return this.asking ? this.vm.true : this.vm.false
  }

  runtime() {
    using key = this.vm.newSymbolFor('codeMode')
    this.asking = true
    try {
      return this.vm.getProp(this.vm.global, key)
    } finally {
      this.asking = false
    }
  }

  invoke(method, ...args) {
    using runtime = this.runtime()
    using fn = runtime.getProp(method)
    const handles = args.map((arg) => this.vm.hostToHandle(arg))
    try {
      this.vm.callFunction(fn, runtime, ...handles).dispose()
    } finally {
      for (const handle of handles) handle.dispose()
    }
  }

  startProgram(expression, namespaces) {
    this.invoke('define', JSON.stringify(namespaces))
    try {
      using program = this.vm.evalCode('(' + expression + '\n)', 'program.js')
      const actual = this.vm.typeof(program)
      if (actual !== 'function') return { _tag: 'source-not-a-function', actual }
      using runtime = this.runtime()
      using run = runtime.getProp('run')
      using source = this.vm.newString(expression)
      this.vm.callFunction(run, runtime, program, source).dispose()
    } catch (cause) {
      const message = describe(cause)
      return cause instanceof JSException && message.includes('SyntaxError') && this.stopped() === undefined
        ? { _tag: 'source-invalid', message }
        : this.failed(message)
    }
    return this.runUntilFinishedOrWaiting()
  }

  stopped() {
    if (this.refused !== undefined) return { ...this.refused, progress: this.progress }
    return this.progress.interruptPolls > this.limits.maxInterruptPolls
      ? { _tag: 'cpu-limit', progress: this.progress }
      : undefined
  }

  failed(message) {
    return this.stopped() ??
      { _tag: 'program-failed', reason: 'threw', thrown: message, message, progress: this.progress }
  }

  runUntilFinishedOrWaiting() {
    try {
      this.vm.executePendingJobs()
    } catch (cause) {
      return this.failed(describe(cause))
    }
    const stopped = this.stopped()
    if (stopped !== undefined) return stopped
    using runtime = this.runtime()
    using outcome = runtime.getProp('outcome')
    if (outcome.isUndefined) {
      return { _tag: 'waiting', image: this.vm.snapshotBytes(), calls: this.calls, progress: this.progress }
    }
    const finished = JSON.parse(outcome.toString())
    if (finished._tag === 'completed' && this.calls.length > 0) {
      const dropped = this.calls.map(({ namespace, method }) => namespace + '.' + method).join(', ')
      return this.failed('The program returned without awaiting ' + dropped + ', so it did not run. Await every call.')
    }
    return { ...finished, progress: this.progress }
  }

  [Symbol.dispose]() {
    this.vm.dispose()
  }
}

export default class CodeInterpreter extends WorkerEntrypoint {
  async step(step) {
    if (step._tag === 'start') {
      using machine = await Machine.start(step.limits)
      return machine.startProgram(step.expression, step.namespaces)
    }
    using machine = await Machine.restore(step.image, step.limits, step.progress)
    for (const { id, succeeded, payload } of step.settled) machine.invoke('settle', id, succeeded, payload)
    return machine.runUntilFinishedOrWaiting()
  }
}
`
