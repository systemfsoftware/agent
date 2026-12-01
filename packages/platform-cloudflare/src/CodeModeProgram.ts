import {
  type ExportDefaultDeclaration,
  type Expression,
  type ExpressionStatement,
  type ModuleDeclaration,
  parse,
  type Program,
  type Statement,
} from 'acorn'

import type { CodeModeProgram } from './CodeModeProgram.schema'

type BodyEntry = Statement | ModuleDeclaration

const PARSE_OPTIONS = { ecmaVersion: 'latest', sourceType: 'module', locations: true } as const
const FENCE_OPEN = /^\s*(?:```|~~~)[^\n]*\n/
const FENCE_CLOSE = /\n\s*(?:```|~~~)\s*$/
const TRAILING_POSITION = /\s*\(\d+:\d+\)\s*$/
const MAX_MESSAGE = 2_000

interface SourcePosition {
  readonly line: number
  readonly column: number
}

interface AcornSyntaxError extends SyntaxError {
  readonly loc: SourcePosition
}

const isAcornSyntaxError = (cause: unknown): cause is AcornSyntaxError => cause instanceof SyntaxError

const stripMarkdownFence = (source: string): string =>
  FENCE_OPEN.test(source) ? source.replace(FENCE_OPEN, '').replace(FENCE_CLOSE, '') : source

const isFunctionExpression = (expression: Expression): boolean =>
  expression.type === 'FunctionExpression' || expression.type === 'ArrowFunctionExpression'

const isFunctionExpressionStatement = (entry: BodyEntry): entry is ExpressionStatement =>
  entry.type === 'ExpressionStatement' && isFunctionExpression(entry.expression)

const positionText = (position: SourcePosition): string => `line ${position.line}, column ${position.column + 1}`

const invalidProgram = (message: string): CodeModeProgram => ({
  _tag: 'Invalid',
  message: message.slice(0, MAX_MESSAGE),
})

const emptyFailure = (): CodeModeProgram =>
  invalidProgram(
    'The program is empty; write one JavaScript async function expression, or a statement list whose last expression is the JSON value to return',
  )

const unparsableFailure = (): CodeModeProgram => invalidProgram('SyntaxError: The program is not valid JavaScript')

const syntaxFailure = <Cause>(cause: Cause): CodeModeProgram => {
  if (!isAcornSyntaxError(cause)) return unparsableFailure()

  return invalidProgram(
    `SyntaxError: ${cause.message.replace(TRAILING_POSITION, '')} at ${positionText(cause.loc)}`,
  )
}

const withoutTerminator = (text: string): string => text.replace(/;\s*$/, '')

const statementExpression = (statement: ExpressionStatement, source: string): string =>
  withoutTerminator(source.slice(statement.start, statement.end))

const defaultExportExpression = (
  declaration: ExportDefaultDeclaration,
  source: string,
): string => withoutTerminator(source.slice(declaration.start, declaration.end).replace(/^export\s+default\s+/, ''))

const moduleOf = (expression: string): CodeModeProgram => ({
  _tag: 'Normalized',
  moduleSource: `export default (${expression});`,
})

const statementListModule = (head: string): CodeModeProgram => ({
  _tag: 'Normalized',
  moduleSource: `export default async () => {\n${head}\n};\n`,
})

const defaultExportModule = (expression: string): CodeModeProgram => ({
  _tag: 'Normalized',
  moduleSource: [
    'export default async () => {',
    `  const program = (${expression});`,
    '  return typeof program === "function" ? await program() : await program;',
    '};',
    '',
  ].join('\n'),
})

const normalizeDefaultExport = (
  declaration: ExportDefaultDeclaration,
  source: string,
): CodeModeProgram =>
  declaration.declaration.type === 'FunctionDeclaration'
    ? moduleOf(defaultExportExpression(declaration, source))
    : defaultExportModule(defaultExportExpression(declaration, source))

const normalizeStatements = (
  body: ReadonlyArray<BodyEntry>,
  source: string,
): CodeModeProgram => {
  const last = body[body.length - 1]

  return last.type === 'ExpressionStatement'
    ? statementListModule(
      `${source.slice(0, last.start)}return (${statementExpression(last, source)});`,
    )
    : statementListModule(source.slice(0, last.end))
}

const functionEntry = (entry: BodyEntry, source: string): CodeModeProgram =>
  isFunctionExpressionStatement(entry)
    ? moduleOf(statementExpression(entry, source))
    : normalizeStatements([entry], source)

const normalizeSingle = (entry: BodyEntry, source: string): CodeModeProgram =>
  entry.type === 'ExportDefaultDeclaration'
    ? normalizeDefaultExport(entry, source)
    : functionEntry(entry, source)

const normalizeBody = (body: ReadonlyArray<BodyEntry>, source: string): CodeModeProgram =>
  body.length === 1 ? normalizeSingle(body[0], source) : normalizeStatements(body, source)

const normalizeParsed = (program: Program, source: string): CodeModeProgram =>
  program.body.length === 0 ? emptyFailure() : normalizeBody(program.body, source)

const parseProgram = (source: string): CodeModeProgram => {
  try {
    return normalizeParsed(parse(source, PARSE_OPTIONS), source)
  } catch (cause) {
    return syntaxFailure(cause)
  }
}

export const normalizeCodeModeProgram = (source: string): CodeModeProgram => parseProgram(stripMarkdownFence(source))
