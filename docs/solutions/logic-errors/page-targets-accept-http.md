---
title: Page target schemas enforce credential-freedom, not HTTPS
date: 2026-12-20
category: logic-errors
module: effect-agent sandbox page schemas
problem_type: logic_error
component: api_layer
symptoms:
  - "Page capture and inspection refuse a credential-free http://localhost preview URL"
root_cause: logic_error
resolution_type: code_fix
severity: medium
tags: [page-capture, page-inspection, url-validation, local-preview]
---

# Page target schemas enforce credential-freedom, not HTTPS

## Wrong assumption

An HTTPS-only check was taken for a security boundary. In the effect-agent sandbox package, page
targets are caller-authorized and the schema's own job is to accept a bounded, absolute, credential-free
URL. Sibling navigation schemas in the same package (`InteractiveBrowserTargetUrl` and
`PageCaptureLinkUrl`) already accept both `http://` and `https://`; only the page capture target and
page inspection target additionally required `https://`. That extra restriction did not add
credential protection — the user-name and password checks already do that — and it refused a local
preview served over `http://localhost`.

## How to spot it

When a URL validator in a package refuses a scheme its siblings accept, compare the validators before
changing the caller. Here the same `isCredentialFreeWebUrl` helper was called with `allowHttp: false`
for `PageCaptureTargetUrl` and `allowHttp: true` for `PageCaptureLinkUrl`, while `PageInspectionTargetUrl`
encoded the HTTPS-only rule again in its own regular expression. A local `http://` preview failing at
request decoding, before the browser starts, points at the schema, not the caller.

## What would have caught it

A schema-level check that decodes one credential-free `http://localhost` page target for capture and
one for inspection would fail on the HTTPS-only predicates. A package-wide review or check that all
page-target URL schemas accept the same credential-free schemes would also have caught the divergence
between the two schemas and their already permissive siblings.
