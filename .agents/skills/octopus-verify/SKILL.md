---

name: octopus-verify
description: Select and run Octopus verification for a fix, feature or review. Decide whether a permanent regression test is justified.
---

# Octopus verify

Read the [area guide](../../../docs/internals/testing.md) and check its source paths against the current checkout.

Name the user-visible failure and the smallest real boundary capable of reproducing it. Inspect existing suites and their opt-in conditions. Use disposable data and run the relevant implementation before and after the fix.

For UI use the actual app with suitable recorded turns. Confirm the fixture contains the event at issue. Check the live suite registration guard before interpreting a zero-failure run. For provider claims run the live operation. For persistence reopen the database. For a worktree inspect the resulting files and branch. Record blocked or skipped checks separately.

Before adding a test, explain which likely consequential regression escapes current evidence. Extend one existing case when possible. Keep temporary diagnostics out of the patch. Finish with scenario, observation, verification commands, remaining gaps and any reason for retaining new coverage.
