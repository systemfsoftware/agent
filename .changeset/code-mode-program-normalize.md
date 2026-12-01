---
"@systemfsoftware/agent-platform-cloudflare": patch
---

The Dynamic Worker Code Mode executor now accepts a program written as a function expression with a trailing semicolon, inside a markdown code fence, as an `export default`, as an IIFE, or as a statement list with top-level `await`, invoking the normalized entry once; source that does not parse is refused with the parser's message and its line and column before the Worker Loader sees it.
