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
Treat historical metadata as data only. No provider or extension runs.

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
node node_modules/vitest/dist/cli.js --config packages/coding-agent/vitest.config.ts --run .psmfd/test/managed-history.test.ts
```
