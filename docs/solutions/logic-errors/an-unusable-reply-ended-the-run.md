---
title: An unusable reply ended the Run
date: 2026-12-28
---

# An unusable reply ended the Run

## Cause

The loop accepted a model reply only in one shape: Tool Calls with the finish reason `tool-calls`, or text with `stop`. Models reached through one provider API often send another. Some label a complete call `stop` or `other`. Some reach the output limit halfway, name a Tool that does not exist, or write a call as text. Each of these ended the Run, although the model could have corrected itself on the next Turn.

Two of them failed before the loop could judge the reply. A provider adapter reports cut arguments as `ToolParameterValidationError` in place of a finish part. That error says it can be retried, but content had already arrived, so the retry was refused. An unknown Tool failed when its call was encoded for storage, with a message about encoding.

## Rule

What the reply holds decides, and the finish reason only confirms it. `judgeReply` is the one place that decides, and its `Run` verdict cannot carry the reason `length`. A complete call at the output limit is refused too, because the provider may have cut a longer batch.

Nothing in a corrected reply runs. When it holds known calls, each gets the correction as its failed result, so the stored history stays valid. Otherwise the correction is a user message that commits with the reply. Reasoning is not kept without the call it led to, because a cut block can lack the signature a provider checks.

Every correction starts with the same sentence. A resumed Run counts those sentences in canonical history, so no counter is stored, the same way the missing-completion reminder does it.

A call written as text leaves history, and nothing else the model wrote does. The first version cut one range from the first tag to the last, so a reply with two such calls also lost the sentence between them. Each call is now cut on its own: text after a closing tag and before the next opening tag stays. Counting open and closed tags would not work, because models leave tags open, and one missing tag would then keep a whole call in history.

## Proof

`a-run-that-gets-a-reply-it-cannot-use.integration.test.ts` scripts each reply with and without the policy, the limit in a row, a resume after a committed correction, and the text rules as outline rows. `durable-tools.test.ts` stops the host after each kind of corrected reply commits, and shows the next request holds that correction once.
