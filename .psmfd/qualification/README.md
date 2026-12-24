# Managed history qualification

This fork-only experiment has no CLI entry point or production transport.
Create one receiver per independently trusted launch selection. Supply the
trusted sidecar descriptor separately from the exact bytes it describes.
The sidecar must already have checked file ownership, selection and JSON
key uniqueness. SHA-256 checks the bytes against that descriptor. It
cannot authenticate a sender who supplies both. Any attempt consumes the
receiver, including cancellation or rejection.

The receiver accepts up to 8 MiB of UTF-8 JSONL with a v3 header, a single
root and parent-before-child entries. It supports text messages with
completed assistant turns, model changes, thinking level changes and
session info. Unsupported optional fields, including assistant diagnostics
and deferred handles, reject the snapshot. Tool definitions are historical
metadata only. Tool calls and compaction require separate qualification.
Treat historical metadata as data only. Restoring history runs no provider or extension.

The session manager stays in memory. Context and pending entries are
copies. Appended user text is a proposal against the frozen receipt.
There is no source filename or save operation. Before enabling writes,
the host must independently reauthorize the selection and atomically
check the base against the receipt when committing. On mismatch, reject
the proposal and refresh. Never blindly append to a reopened path.

Run from the repository root after installing locked dependencies.
Run these explicitly because regular workspace discovery can skip the
hidden overlay.

```sh
node_modules/.bin/tsc -p .psmfd/qualification/tsconfig.json
node node_modules/vitest/dist/cli.js --config packages/coding-agent/vitest.config.ts --run .psmfd/test/managed-history.test.ts .psmfd/test/managed-session.test.ts
```

## Offline managed session inspection

Only use synthetic fixtures in a keyless test process with an isolated
home. The trusted host validates the profile, runtime, workspace and
application root independently of the transcript. Call
`inspectSession(applicationRoot)` on the verified receiver result before
appending a proposal. It derives the agent directory from the selected
profile, starts a managed-v1 AgentSession without extensions or tools,
copies the restored messages and disposes the session before returning.
No prompt is submitted. If a proposal arrives during startup, discard
the inspection. The proposed entry remains available to the host.

Session startup can add missing thinking metadata. A private in-memory
copy keeps those changes out of the original branch and its proposals.
This probe grants no authority to persist entries or resume a live pane.

## Persistent read-only qualification

For repeated reads, call `await history.openReadOnlySession(applicationRoot)`
under the same isolation requirements. Keep the returned reader private to
one verified launch. Its `dispatch` accepts only Pi's `get_messages` command
with a nonempty string ID (up to 128 characters) and no additional fields.
Each response contains a detached copy from the same AgentSession.
There is no general command loop, prompt, tool dispatch or persistence.

Allow one reader at a time per receiver result. Use `reader.dispose()` in
a finally block on EOF, error or shutdown. Aborting the receiver signal or
appending a proposal revokes the reader. The host owns transport framing,
deadlines and child termination. Revalidate the source and listing before
using a response. A live reader cannot observe host-side changes by itself.

## Offline writable turn

In a keyless test process with synthetic data, call
`await history.runOfflineTurn(applicationRoot)` with no reader open. This
single-use probe sends a fixed prompt through a real managed AgentSession
on a private in-memory copy. Each session uses its own faux provider with
one fixed reply, even when history names another model. No caller can
choose the prompt, model or provider. The RPC reader still accepts only
`get_messages`.

The probe returns a detached transcript after checking the reply and
disposes the session on completion or failure. Abort or a concurrent
proposal invalidates the result. A failed turn requires a fresh receiver
to try another turn. Reopening a reader after success sees the original
history. No entry is proposed, committed or acknowledged by this probe.
Post-commit recovery and pane rebinding remain host qualification work.
