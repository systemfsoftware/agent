# Restore completion reminders from canonical history

## Cause

A durable resume rebuilds the interpreter from canonical responses and resume accounting. The missing-completion counter and queued reminder lived only in `RunContext`, so every resume reset the budget and dropped the reminder. Using `unshift` also let a new reminder overtake a follow-up that was already queued.

## Rule

The canonical response suffix is the durable source of truth. Count trailing assistant Turns without Tool Calls, bounded by the resumed Run's committed Turn count. If the latest canonical message is that plain-text assistant response, reconstruct the policy-owned reminder and drain it at the initial non-batch resume seam. A user message after that response means input is already committed; do not enqueue a duplicate. New reminders append after existing follow-ups.

No second persisted copy is needed. A crash before the next response still has the same canonical suffix, so resume reconstructs the same reminder and budget again.

## Proof

`packages/effect-agent/tests/a-run-that-skips-its-completion-tool.integration.test.ts` exercises the OpenAI-compatible client against its local stand-in. It proves that resume keeps the spent budget and sends the restored reminder, that a queued follow-up precedes a new reminder, and that Tool Calls reset the suffix.
