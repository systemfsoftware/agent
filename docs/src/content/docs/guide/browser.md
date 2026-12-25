---
title: Browser tools
description: Choose native search, stateless page capture, or a host-owned browser session.
---

<a id="browser-tools"></a>

Use `WebSearch.native({ tool })` to put a provider's hosted search tool in the agent's own model
call. For a known page, a capture returns one bounded result; a browser session keeps a live page
for navigation and input. Your application owns destination access, credentials, and cleanup.

## Choose an adapter

| Need                                             | Capability                                | Host setup                                                     |
| ------------------------------------------------ | ----------------------------------------- | -------------------------------------------------------------- |
| Render content, links, or selector groups        | PageCapture with Quick Actions            | Cloudflare browser binding                                     |
| Capture a page from Node or a Worker             | PageCapture with REST                     | Account ID, redacted token, Effect HttpClient                  |
| Take an ephemeral PNG or JPEG screenshot         | PageScreenshot with Quick Actions         | Cloudflare browser binding                                     |
| Inspect a page's errors, script and screenshots  | PageInspection with Browser Sessions      | Cloudflare browser binding, optional lifecycle credentials     |
| Let an agent navigate and interact with websites | BrowserUse + Code Mode + Browser Sessions | Worker Loader, browser binding, optional lifecycle credentials |

## Capture a page

```ts twoslash
import {
  CapturePageMarkdown,
  PageCapture,
  PageCaptureLimits,
  PageCaptureRequest,
  PageResourcePolicy,
  PageUrlTarget,
} from '@systemfsoftware/agent/page-capture'
import { Effect } from 'effect'

const readPage = Effect.gen(function*() {
  const capture = yield* PageCapture
  return yield* capture.capture(
    PageCaptureRequest.make({
      target: PageUrlTarget.make({ url: 'https://example.com/' }),
      action: CapturePageMarkdown.make({}),
      engine: 'chromium',
      limits: PageCaptureLimits.make({ maxOutputBytes: 256 * 1024 }),
      resourcePolicy: PageResourcePolicy.make({
        allowRequestPatterns: ['^https://example\\.com(?:[/?#]|$)'],
      }),
    }),
  )
})
```

Supply `browserQuickActionCaptureLayer` with `BrowserQuickActionBrowserBinding.layer({ browser })`
in a Worker, or use `browserRestCaptureLayer({ accountId, apiToken })` with an Effect HTTP client.
Applications compose their own native Effect AI tools over this port; the
[sandbox example](https://github.com/systemfsoftware/agent/blob/main/examples/sandbox/src/web.ts)
shows read, scrape, and screenshot tools.

Set the target, action, engine, resource policy, and response byte limit before dispatch.
`PageCapture` returns rendered HTML, Markdown, links, or grouped selector scrape results.
Choose an engine per operation; unsupported choices fail explicitly. There is no automatic engine
fallback. A resource URL allowlist does not provide connection-time private-network isolation.
For already approved HTML, use `PageHtmlTarget` and deny browser subrequests when the workload
requires no further egress.

The capture byte limit is separate from the Agent's 50 KiB default
[tool-result budget](/concepts/budgets/). Use
[saved tool outputs](/guide/context-management/#limit-tool-output) for follow-up reads of larger captures.
For multiple pages, the application owns traversal and its host authorization, page/depth limits,
total bytes, and deadline.

For rendered pages, use a finite `waitForSelector` for the content you need. Navigation completion
alone may return only a loading shell. Treat rendered text as untrusted, and distinguish missing
content from evidence that something is absent.

`PageScreenshot` returns image bytes from a separate ephemeral pass. Its request fixes the engine,
image format (`PageScreenshotPng`, or `PageScreenshotJpeg` with a `quality` from 0 to 100),
viewport, resource policy, navigation options, and byte limit. Authorize the URL before capture
and recheck authority before publishing the result. Interrupting local waiting for a Quick Action
does not confirm termination of its unresolved remote browser request.

## Inspect a page

`PageInspection` runs one pass in a single browser session and closes it. Use it to check a page you
serve: it reports the document `status`, a named `responseHeader` and the `landedUrl`; console errors
and uncaught page errors (`findings`); failed requests and responses with status 400 or above
(`failedRequests`); the JSON value of one `script`; and one screenshot per named viewport. Listeners
attach before navigation, so errors during load are included. `browserSessionInspectionLayer` from
`@systemfsoftware/agent-platform-cloudflare/browser-inspection` implements it over `BrowserSessions`.

- `readiness` waits after the load event for `pageFunction` to become truthy and for the network to
  stay idle for `networkIdleMillis`. If either does not hold within `timeoutMillis`, the pass
  continues with `PageReadyTimedOut`, carrying the value of `pendingFunction` when you give one.
- `ignoreFailedRequests` lists the requests that are expected to fail on your pages. A rule matches by
  `urlPrefix`, and optionally by `resourceType` and `status`.
- `viewports` are named; the first applies before navigation and later ones resize the same page.
  Each has its own `PageScreenshotPng` or `PageScreenshotJpeg` format.
- Navigation that lands outside `allowedOrigins` (default: the target's origin), checked after load and again after readiness, fails with
  `PageInspectionOriginRefusedError` before readiness functions or the script run there.
- A pass that never reaches the page returns `PageInspectionNotRun` with `BrowserUnavailable`,
  `ConcurrencyLimited`, `OriginUnreachable` or `NavigationTimedOut`, not an error.

`timings` reports `launchMillis` (opening the session), `readyMillis` (navigation start until
readiness) and `totalMillis`. Everything the pass returns is page-influenced, untrusted content.

## Interact with a browser

`InteractiveBrowser` owns one bounded pass. Its immutable network policy makes the distinction
explicit: `ExactHosts` is a URL allowlist, **not** connection-time private-network isolation.
`PublicWeb` requires that isolation and is unsupported by the Cloudflare adapter. `Unrestricted`
opts out of both host and private-network containment; only trusted host code should select it.

`BrowserUse` gives the model one Code Mode tool. The model writes JavaScript for the website
it actually encounters, using Chrome DevTools Protocol (CDP) to inspect the DOM, evaluate page
JavaScript, navigate, or send native input. There is no framework classifier deciding which
elements are actionable.

```ts twoslash
import { BrowserUse } from '@systemfsoftware/agent'
import { Toolkit } from 'effect/ai'

const browser = BrowserUse.make()
const tools = Toolkit.make(browser.tool)
```

Provide `BrowserUse.layer` with the scoped adapter from
`@systemfsoftware/agent-platform-cloudflare/browser-use`, then pass those handlers to
`CloudflareCodeMode.layer(browser, { loader, owner, handlers })`. The adapter borrows an existing
`BrowserSession`; the executor runs each program in a fresh Worker with no ambient network,
bindings, or secrets. The browser remains attached across programs.

Inside a program, `cdp.send({ method, params, targetId?, frameId? })` sends a CDP command.
`cdp.tabs({})` discovers pages in the session's context, `cdp.newTab({})` opens a blank page,
and `cdp.closeTab({ targetId })` closes a secondary page. Omit `targetId` to address the original
page. Browser and Target protocol domains are reserved for the host.
Use `cdp.frames({ targetId? })` to discover frames, including cross-origin frames, and `frameId` to
route commands to a frame's session. `Page.createIsolatedWorld` supplies an execution context
for evaluating JavaScript in that frame.

Successful responses retain the CDP shape: `Runtime.evaluate` with `returnByValue: true`
returns the value at `response.result.value`, and `Runtime.getExceptionDetails` returns its
diagnostic metadata unchanged. Page execution exceptions reject `cdp.send` with
`BrowserUseError` code `evaluation`, carrying the page diagnostic into Code Mode's failure
report unless the program catches it. An evaluation may have changed the page before throwing;
inspect current state before further actions. The default tool guidance asks the model to correct
inspection errors with a smaller program and continue authorized work.

For example, the model can inspect a page with:

```js
;(async () => {
  const response = await cdp.send({
    method: 'Runtime.evaluate',
    params: {
      expression: 'document.body.innerText.slice(0, 6000)',
      returnByValue: true,
      awaitPromise: true,
    },
  })
  return response
})
```

The host authorizes every command with current page and target metadata and sets command,
tab, and result limits. Set the adapter’s `maxCommands: null` to let the host-owned session
lifetime bound work without an additional command-count cutoff. Code Mode adds execution and aggregate output limits. A result limit
does not bound the upstream CDP transfer; programs should request small results. CDP events
are not streamed to the program; inspect state or use bounded page-side conditions.

Arbitrary page JavaScript is a broad capability: a URL check or a tool named “read” cannot
guarantee read-only behavior, recipient restrictions, or safe checkout. Enforce network access
outside generated code and authorize the task's actual capabilities. Page content remains
untrusted. A completed command does not prove the website accepted an order, login, or upload;
verify the site's outcome independently. Never replay uncertain input automatically.

## Keep a browser across attempts

`BrowserSessions` keeps a private reference to one exact browser, context, and page while Attempts
borrow scoped attachments. The owner serializes attachments and retains responsibility for closing
the browser at completion, cancellation, or expiry. Disconnecting an attachment preserves the remote
session; a reference cannot recreate an expired page. `session.run` hands its action a
`BrowserSessionPage`; type helpers that take the page with that name, not with Puppeteer's own
`Page`, which is a separate declaration.

<a id="browser-session-options"></a>

| Creation option        | Default                        | Meaning                                                   |
| ---------------------- | ------------------------------ | --------------------------------------------------------- |
| `maxElapsedMillis`     | Required positive safe integer | Fixed session expiry                                      |
| `keepAliveMillis`      | `600_000`                      | Provider idle allowance; maximum `600_000`                |
| `commandTimeoutMillis` | `30_000`                       | Command limit, also bounded by remaining session lifetime |

`BrowserSessions.layer({ browser, lifecycle: { accountId, apiToken } })` confirms `close` through
the Browser Run REST API and can mint read-only Live Views. Omit `lifecycle` to run on the binding
alone: `close` then sends the browser's own close command and returns `"unconfirmed"`, because
nothing confirms that the provider ended the session before its idle expiry, and
`getReadOnlyLiveView` fails with reason `live-view-requires-rest-credentials`.

Keep session references and Live View URLs private. Human takeover requires exclusive control;
read-only viewers can still see page data. Expiry of a viewing URL limits new connections, not
already connected viewers.

`BrowserSessionError.cause` and `BrowserUseError.cause` retain original native failures for trusted
in-process inspection. These properties are non-enumerable and excluded from error Schemas and
JSON. Use `FailureDiagnostic.capture(error)` before crossing a transport boundary to retain a
bounded private diagnostic; keep that diagnostic out of model responses and public logs.

## Fill login or card credentials

`session.fillCredential` resolves host-owned material through `BrowserCredentialAccess`, then fills
supported native controls without submitting the form. The host authorizes the actual page, frame,
and form-recipient origins. Authorize filling itself: input handlers may send data immediately.

For private user entry, prepare the form before showing it to the user:

```ts
const binding = yield * session.prepareCredential(form)
// Retain only form, binding, expiry, and a one-use request ID.
// After private submission, atomically consume the request before filling.
const result = yield * session.fillCredential({ ...form, credential: requestId, binding })
```

Accept values through a separate authenticated endpoint and supply an invocation-scoped
`BrowserCredentialAccess` Layer there. Its resolver can use the submitted values instead of a vault.
Keep material out of conversation input, history, checkpoints, and telemetry. The binding pins the
page, document, form, and controls across attachments; a changed target requires a fresh request.
The host owns request expiry and one-use consumption. Retain only the outcome after filling;
process loss or an uncertain result never permits replaying the values.

Credentials stay out of the fill API's results and telemetry, but generated page JavaScript can
read filled fields and the website may echo values in later observations or screenshots.
CDP also has access to browser cookies. Your disclosure policy must cover those outputs. Uncertain fills or
actions must not be blindly retried; confirmed browser cleanup does not undo website effects.

The [browser-speed example](https://github.com/systemfsoftware/agent/tree/main/examples/browser-speed)
shows a runnable interactive application. Consult the
[session API](https://github.com/systemfsoftware/agent/blob/main/packages/platform-cloudflare/src/BrowserSession.ts)
for attachment and cleanup details.
