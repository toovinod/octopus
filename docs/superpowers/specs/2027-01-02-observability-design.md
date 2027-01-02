# Logs, traces and metrics

Status: proposed on 2027-01-02, waiting for approval.

## Goal

When something goes wrong on a user's computer, Octopus has saved enough to explain it without repeating the problem.
Nothing leaves the computer unless the user turns it on.

## Today

- The daemon prints logs to stderr and the desktop shell keeps one small file, which is deleted when it fills up.
- Spans are named in the code, but nothing saves them.
- There are no metrics.

## What we build

1. **Log files.** The daemon writes its own log as one JSON object per line, in `logs/` inside its data directory. It keeps 5 files of 5 MB and deletes the oldest.
2. **Trace file.** Always on, in the same directory, 5 files of 10 MB. Each finished span is one line with its name, time, outcome and IDs. Fast successful database spans are left out.
3. **Metrics.** Turn time, turns by outcome, and time a task waits in the queue. By agent and outcome only. A summary line goes into the trace file every 5 minutes when something changed.
4. **Your own server.** Sends the same logs, traces and metrics as OpenTelemetry over HTTP to one address, with the exporters Effect already has. No new dependency.
5. **Settings > Privacy.** Off by default, or Your own server with an address, Test and Save. A button opens the log folder.

"Share basic data" is not built or shown until a receiving service and a privacy policy exist.

## Rules

- Never recorded: prompts, replies, file contents, command lines and their output, tokens, keys, bearer URLs, environment values, raw provider messages, and project or branch names.
- Span and log fields are an allowed list. A field that is not on it is dropped and counted, so a new field cannot leak by mistake.
- An error is saved as its type, a safe message and where it happened.
- The same filter runs before the files and before the server.
- Writing never slows an agent down: lines go through a bounded buffer, and when it is full the newest are dropped and counted. A full disk or a server that is down never fails a turn.
- Files can be read only by the user.
- The server address must be http or https without a user name or password in it. Plain http is allowed only for this computer and the local network.
- Turning it off stops sending right away and drops what was waiting.

## Tests

- Real files: rotation, the size limit, restart, a folder that cannot be written.
- A real turn through the replay agent with a marker text in the prompt, the reply, a command and a key. The marker may not appear in any file or in anything a real local HTTP receiver gets.
- Off sends nothing. Switching on and off takes effect without a restart. A server that is down or slow does not slow a turn.
- Measured cost of a long streamed turn before and after.

## Not in this PR

Sharing data with Octopus, sign-in headers for the server, crash reports of the desktop shell, and a log viewer in the app.
