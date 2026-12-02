---
"@systemfsoftware/agent": patch
"@systemfsoftware/agent-platform-cloudflare": patch
---

The Dynamic Worker Code Mode executor now normalizes a model program written with TypeScript annotations, a markdown code fence, a bare or semicolon-terminated function expression, an `export default`, an IIFE, or a statement list with top-level `await`, and refuses a program that still does not parse with a `CodeSourceError` carrying the parser message, its line and column, the offending line, and a valid example. A program refused at that boundary never started, so its Tool Call no longer consumes the Run's Tool-call budget; three consecutive boundary refusals end the Run with its own `CodeModeBoundaryRefusalLimitExceeded` stop tag, carrying the refusal limit and observed count, instead of a generic policy or budget stop.
