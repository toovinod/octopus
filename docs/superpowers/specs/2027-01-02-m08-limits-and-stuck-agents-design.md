# M08: usage limits and stuck agents

Status: approved on 2027-01-02, with the mockup.

All new code follows `docs/internals/effect.md`, including its rules for errors, logs, span names and time limits.

## Why

When Claude or Codex reaches a plan limit today, the turn simply fails.
A helper that hits the limit becomes a failed task, tasks that depend on it fail too, and the lead has to work out what happened.
Nothing continues after the reset unless the user comes back and retries.
An agent that goes silent looks the same as one that is working.

## What the user gets

1. A task that hits a usage limit is **paused**, not failed. It keeps its chat, checkout and files, and shows when the limit resets.
2. The user can let it continue by itself at the reset, or continue it by hand.
3. Other providers' tasks keep running. Queued tasks for the limited provider wait instead of starting and failing.
4. An agent that has been silent for 10 minutes says so. Nothing is stopped automatically.

## Usage limits

### Recognising one

Only structured signals count, never the wording of a reply.

- Codex: a failed turn whose `codexErrorInfo` is `usageLimitExceeded`.
- Claude: a failed turn with the SDK's rate limit error, together with a `rejected` usage window.
- The reset time comes from the rejected window. If the provider gives none, it is shown as unknown.
- Spending limits on API keys, login errors, overload and network errors stay failures as they are now.

`TurnResult` gets an optional `limit: { resetsAt: string | null }` on `failed`. Each adapter sets it, so the rest of Octopus needs no provider-specific code.

### Pausing

- A new task status `paused`. It is not final: dependents keep waiting, and the lead is not told that the helper failed.
- The lead gets one message that the helper is paused and until when. `task_status` and `task_wait` report it, and `task_wait` returns instead of waiting for hours.
- The chat owns the pause (`AgentSession.limitPause`): reset time, whether it continues by itself, and how often it already did. It is stored with the event that caused it, so a restart of Octopus changes nothing.
- A task follows its chat: it is `paused` while its chat is, and works again when the chat does. There is one timer and one place that sends the message, for helpers and ordinary chats alike.
- A paused writer keeps its checkout reserved.
- Cancel, Message and Hand off work on a paused task. A message is kept and sent when it continues. Handing it to another provider is always the user's choice.

### Continuing

- **Continue at reset** is off by default, with one global setting and a choice per paused task or chat.
- Continuing sends one short message into the same provider session: the limit has reset, check what is already done, then carry on. It uses the same account, model and checkout.
- The chat is marked `continuing` in the database before the message goes out, so Continue now and the timer cannot both send it. If Octopus stops in between and the history does not show the message, the pause becomes `uncertain` and is never repeated by itself.
- At the reset Octopus checks again that the task is still paused, the setting is still on and the account is the same. Tasks on one account continue a few seconds apart.
- If the limit is hit again, the task pauses again with the new reset time. After three pauses without a completed turn between them it waits for the user.
- An unknown reset never continues by itself.
- If the Mac was asleep or Octopus was closed at the reset, it continues once when Octopus runs again.

### Ordinary chats

A chat that hits the limit shows the same bar above the composer, with the same choice. The setting lives in Settings: **Continue after usage limits**, off by default.
Messages the user sends before the reset go to the provider as they do today.

### Queued tasks

A queued task whose provider account has a rejected window with a reset in the future waits, with the reason shown in the existing grey line.
Tasks for other accounts and providers start as usual.

## Silent agents

- The daemon already records when an agent last sent anything. A running turn that has been silent for 10 minutes gets a line in the task panel. Waiting for the user's approval or answer does not count.
- If a command is running, the line names that instead, because a long build or test is normal.
- `task_status` gives a lead the same number of minutes, so it can redirect or stop the helper with the M07 tools.
- Octopus never stops a silent agent by itself. Silence does not prove that it is stuck, and stopping can lose work.
- An agent whose process ends already fails its task today. That stays.

## Left out

- **Switching provider automatically.** It would send the user's work to another company and spend another plan without asking.
- **Switching the provider of an ordinary chat.** M10, which adds the context transfer it needs. Hand off covers tasks.
- **Retrying network errors and overload.** Both agents already retry these themselves.
- **Loop detection.** No reliable signal yet.
- **Spending limits.** The ledger, later.

## Work split

1. Recognising limits in both adapters, and the chat side. Opus.
2. Paused tasks, continuing and queued tasks in the orchestrator. Astra.
3. Panel, composer bar, setting, silent agents and docs. Opus, after 1 and 2.

Neon and Astra review the merged result.

## Done when

- Tests with real SQLite and services cover: a limit during a helper's turn while a sibling on the other provider finishes, a dependent that waits, a restart before the reset, and a reset that passed while Octopus was closed.
- Continue now racing the timer sends one message. Cancelling or switching the setting off before the reset sends none.
- A changed account does not continue.
- Both adapters are tested with the recorded or documented shape of a limit error.
- A real limit is not provoked on purpose. Until one is met naturally, the docs say that the live reset is unverified.
