import { normalizeCode } from '@cloudflare/codemode'
import { parse, type Program } from 'acorn'
import { transform } from 'sucrase'

import type { CodeModeProgram } from './CodeModeProgram.schema'

const PARSE_OPTIONS = { ecmaVersion: 'latest', sourceType: 'module', locations: true } as const
const TRAILING_POSITION = /\s*\(\d+:\d+\)\s*$/
const MAX_MESSAGE = 2_000
const MAX_OFFENDING_LINE = 300
const VALID_EXAMPLE = 'async () => ({ ok: true })'

interface SourcePosition {
  readonly line: number
  readonly column: number
}

interface PositionedSyntaxError extends SyntaxError {
  readonly loc: SourcePosition
}

const isPositionedSyntaxError = (cause: unknown): cause is PositionedSyntaxError => cause instanceof SyntaxError

const invalidProgram = (message: string): CodeModeProgram => ({
  _tag: 'Invalid',
  message: message.slice(0, MAX_MESSAGE),
})

const offendingLine = (text: string, line: number): string =>
  (text.split('\n')[line - 1] ?? '').trim().slice(0, MAX_OFFENDING_LINE)

const positionedFailure = (
  cause: PositionedSyntaxError,
  text: string,
  columnOffset: number,
): CodeModeProgram =>
  invalidProgram(
    `SyntaxError: ${cause.message.replace(TRAILING_POSITION, '')} (line ${cause.loc.line}, column ${
      cause.loc.column + columnOffset
    })\n  ${offendingLine(text, cause.loc.line)}\nExample: ${VALID_EXAMPLE}`,
  )

// Acorn reports a zero-based column; sucrase already reports a one-based one.
const syntaxFailure = <Cause>(
  cause: Cause,
  text: string,
  columnOffset: number,
): CodeModeProgram =>
  isPositionedSyntaxError(cause)
    ? positionedFailure(cause, text, columnOffset)
    : invalidProgram(`SyntaxError: the program could not be parsed\nExample: ${VALID_EXAMPLE}`)

// Rewriting `?.` and `??` would put helper functions before the program, and the interpreter runs both as written.
const stripTypeScript = (source: string): string =>
  transform(source, { transforms: ['typescript'], disableESTransforms: true }).code

const CODE_FENCE = /^```(?:js|javascript|typescript|ts|tsx|jsx)?\s*\n([\s\S]*?)```\s*$/

const fencedBody = (source: string): string | undefined => {
  const match = CODE_FENCE.exec(source.trim())

  return match === null ? undefined : match[1]
}

const stripCodeFence = (source: string): string => fencedBody(source) ?? source

const normalizedProgram = (source: string): string | CodeModeProgram => {
  const plainSource = stripCodeFence(source)

  try {
    return normalizeCode(stripTypeScript(plainSource))
  } catch (cause) {
    return syntaxFailure(cause, plainSource, 0)
  }
}

const exportedExpression = (moduleSource: string) => (node: Program['body'][number]): ReadonlyArray<string> =>
  node.type === 'ExportDefaultDeclaration'
    ? [moduleSource.slice(node.declaration.start, node.declaration.end)]
    : []

const normalizedModule = (normalized: string): CodeModeProgram => {
  const moduleSource = `export default ${normalized}`

  try {
    const expression = parse(moduleSource, PARSE_OPTIONS).body.flatMap(exportedExpression(moduleSource)).join('')

    return { _tag: 'Normalized', expression }
  } catch (cause) {
    return syntaxFailure(cause, moduleSource, 1)
  }
}

/** @internal */
export const normalizeCodeModeProgram = (source: string): CodeModeProgram => {
  const result = normalizedProgram(source)

  return typeof result === 'string' ? normalizedModule(result) : result
}
