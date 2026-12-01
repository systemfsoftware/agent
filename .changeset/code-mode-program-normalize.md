---
"@systemfsoftware/agent-platform-cloudflare": patch
---

The Dynamic Worker Code Mode executor now normalizes a program with `normalizeCode` from `@cloudflare/codemode` after stripping TypeScript annotations with `sucrase`, so a function expression, a trailing semicolon, a markdown code fence, `export default`, an IIFE, a statement list with top-level `await`, and a TypeScript-annotated program all run; a program that still does not parse is refused with a `CodeSourceError` carrying the parser message, its line and column, the offending line, and a valid example, instead of reaching the Worker Loader.
