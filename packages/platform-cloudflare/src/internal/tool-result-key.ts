import type { ThreadId } from '@systemfsoftware/agent/identifiers'

/** @internal */
export const toolResultKey = (location: { readonly threadId: ThreadId; readonly id: string }): string =>
  `tool-results/${encodeURIComponent(location.threadId)}/${location.id}.json`
