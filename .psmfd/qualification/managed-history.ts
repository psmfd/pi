import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { type TProperties, Type } from "typebox";
import { Compile } from "typebox/compile";
import { ModelThinkingLevelSchema } from "../../packages/ai/src/providers/model-schema.ts";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "../../packages/coding-agent/src/core/agent-session-services.ts";
import {
	assertValidSessionId,
	type FileEntry,
	SessionManager,
} from "../../packages/coding-agent/src/core/session-manager.ts";
import type { RpcResponse } from "../../packages/coding-agent/src/modes/rpc/rpc-types.ts";

interface Selection {
	readonly profileId: string;
	readonly runtimeId: string;
	readonly workspace: string;
	readonly sessionId: string;
}

// Supplied by the trusted sidecar independently of the history body. The
// digest checks delivery, not the authority of the sender.
interface Snapshot extends Selection {
	readonly length: number;
	readonly digest: string;
}

const maxBytes = 8 * 1024 * 1024;
const text = Type.String({ minLength: 1 });
const tokens = Type.Integer({ minimum: 0 });
const counts = { input: tokens, output: tokens, cacheRead: tokens, cacheWrite: tokens };
const cost = Type.Number({ minimum: 0 });
function closed<P extends TProperties>(properties: P) {
	return Type.Object(properties, { additionalProperties: false });
}

const readCommand = Compile(
	closed({ type: Type.Literal("get_messages"), id: Type.String({ minLength: 1, maxLength: 128 }) }),
);
type ReadResponse = Extract<RpcResponse, { command: "get_messages"; success: true }>;

const optionalString = Type.Optional(Type.String());
const blocks = Type.Array(closed({ type: Type.Literal("text"), text: Type.String(), textSignature: optionalString }));
// Historical schemas remain inert data. They never register tools.
const tool = closed({
	name: text,
	description: Type.String(),
	parameters: Type.Record(Type.String(), Type.Unknown()),
	constrainedSampling: Type.Optional(
		Type.Union([
			Type.Literal(false),
			closed({ type: Type.Literal("json_schema"), strict: Type.Enum(["prefer", "require"]) }),
			closed({
				type: Type.Literal("grammar"),
				variants: closed({ openai_lark: optionalString, openai_regex: optionalString }),
			}),
		]),
	),
});
const content = Type.Union([Type.String(), blocks]);
const timestamp = Type.Number({ minimum: 0 });
const base = { id: text, parentId: Type.Union([Type.Null(), text]), timestamp: text };
const header = Compile(
	Type.Object(
		{
			type: Type.Literal("session"),
			version: Type.Literal(3),
			id: text,
			cwd: text,
			timestamp: text,
		},
		{ additionalProperties: false },
	),
);

// Initial managed qualification covers ordinary text turns. Never discard
// unsupported entries or partially reconstruct a tool call or compaction.
const entry = Compile(
	Type.Union([
		closed({ ...base, type: Type.Literal("model_change"), provider: text, modelId: text }),
		closed({ ...base, type: Type.Literal("thinking_level_change"), thinkingLevel: text }),
		closed({ ...base, type: Type.Literal("session_info"), name: Type.Optional(Type.String()) }),
		closed({
			...base,
			type: Type.Literal("message"),
			message: Type.Union([
				closed({
					role: Type.Literal("system"),
					content,
					timestamp,
					sections: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]))),
					toolsAdded: Type.Optional(Type.Array(tool)),
					toolsRemoved: Type.Optional(Type.Array(closed({ name: text }))),
				}),
				closed({ role: Type.Literal("user"), content, timestamp }),
				closed({
					role: Type.Literal("assistant"),
					content: blocks,
					timestamp,
					provider: text,
					model: text,
					api: text,
					stopReason: Type.Literal("stop"),
					responseId: optionalString,
					responseModel: optionalString,
					errorMessage: optionalString,
					rawStopReason: optionalString,
					providerThinkingLevel: optionalString,
					thinkingLevel: Type.Optional(ModelThinkingLevelSchema),
					durationMs: Type.Optional(Type.Number({ minimum: 0 })),
					endTurn: Type.Optional(Type.Boolean()),
					usage: closed({
						...counts,
						reasoning: Type.Optional(tokens),
						cacheWrite1h: Type.Optional(tokens),
						totalTokens: tokens,
						cost: closed({ input: cost, output: cost, cacheRead: cost, cacheWrite: cost, total: cost }),
					}),
				}),
			]),
		}),
	]),
);

function reject(): never {
	throw new Error("Managed history unavailable. Refresh sessions.");
}

function restore(snapshot: Snapshot, payload: Uint8Array): SessionManager {
	if (
		!Number.isSafeInteger(snapshot.length) ||
		snapshot.length <= 0 ||
		snapshot.length > maxBytes ||
		payload.byteLength !== snapshot.length
	) {
		reject();
	}
	// Copy before hashing so decoding observes the very same bytes.
	const bytes = Uint8Array.from(payload);
	if (createHash("sha256").update(bytes).digest("hex").toUpperCase() !== snapshot.digest) reject();
	assertValidSessionId(snapshot.sessionId);
	const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	const entries: FileEntry[] = [];
	const seen = new Set<string>();
	let start = 0;
	while (start < source.length) {
		const newline = source.indexOf("\n", start);
		const end = newline === -1 ? source.length : newline;
		const row: unknown = JSON.parse(source.slice(start, end));
		start = end + 1;
		if (entries.length === 0) {
			if (
				!header.Check(row) ||
				row.id !== snapshot.sessionId ||
				row.cwd !== snapshot.workspace ||
				!Number.isFinite(Date.parse(row.timestamp))
			) {
				reject();
			}
			entries.push(row);
			continue;
		}
		if (!entry.Check(row) || !Number.isFinite(Date.parse(row.timestamp)) || seen.has(row.id)) reject();
		// Parent-before-child ordering precludes cycles and dangling edges.
		if (row.parentId === null ? seen.size !== 0 : !seen.has(row.parentId)) reject();
		seen.add(row.id);
		entries.push(row);
	}
	if (seen.size === 0) reject();
	const manager = SessionManager.inMemory(snapshot.workspace, undefined, entries);
	if (
		manager.getCwd() !== snapshot.workspace ||
		manager.getSessionId() !== snapshot.sessionId ||
		manager.isPersisted() ||
		manager.getSessionFile() !== undefined
	) {
		reject();
	}
	return manager;
}

/**
 * One receiver per trusted launch. A failed attempt requires fresh selection.
 * No CLI flag, path-based open, extension dispatch or provider activity.
 */
export function createManagedHistoryReceiver(selection: Selection) {
	const expected = { ...selection };
	let consumed = false;
	return (descriptor: Snapshot, payload: Uint8Array, signal?: AbortSignal) => {
		if (consumed) reject();
		consumed = true;
		signal?.throwIfAborted();
		try {
			const { profileId, runtimeId, workspace, sessionId, length, digest } = descriptor;
			if (
				!profileId ||
				!runtimeId ||
				!isAbsolute(workspace) ||
				profileId !== expected.profileId ||
				runtimeId !== expected.runtimeId ||
				workspace !== expected.workspace ||
				sessionId !== expected.sessionId
			) {
				reject();
			}
			const receipt = Object.freeze({ profileId, runtimeId, workspace, sessionId, length, digest });
			const manager = restore(receipt, payload);
			const originalCount = manager.getEntryCount();
			let busy = false;
			let closeActive: (() => void) | undefined;
			async function openReadOnlySession(applicationRoot: string) {
				if (busy) reject();
				busy = true;
				try {
					signal?.throwIfAborted();
					if (
						!isAbsolute(applicationRoot) ||
						!/^[a-z][a-z0-9-]{0,47}$/u.test(profileId) ||
						/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/u.test(profileId) ||
						manager.getEntryCount() !== originalCount
					)
						reject();
					const agentDir = join(applicationRoot, "profiles", profileId, "agent");
					const header = manager.getHeader();
					if (!header) reject();
					// Session startup can append missing thinking-level metadata.
					// Keep that mutation out of the verified branch and its proposals.
					const copy = SessionManager.inMemory(
						workspace,
						undefined,
						structuredClone([header, ...manager.getEntries()]),
					);
					const services = await createAgentSessionServices({
						cwd: workspace,
						agentDir,
						startupPolicy: {
							kind: "managed-v1",
							cwd: workspace,
							agentDir,
							sessionDir: join(agentDir, "sessions"),
							systemPrompt: "Offline history qualification",
							extensionPaths: [],
						},
						modelRuntimeSignal: signal,
					});
					signal?.throwIfAborted();
					const { session } = await createAgentSessionFromServices({
						services,
						sessionManager: copy,
						noTools: "all",
					});
					let closed = false;
					function dispose() {
						if (closed) return;
						closed = true;
						closeActive = undefined;
						signal?.removeEventListener("abort", dispose);
						busy = false;
						session.dispose();
					}
					closeActive = dispose;
					signal?.addEventListener("abort", dispose, { once: true });
					function checkCurrent() {
						if (
							closed ||
							signal?.aborted ||
							manager.getEntryCount() !== originalCount ||
							session.sessionId !== sessionId ||
							session.sessionManager !== copy ||
							copy.getCwd() !== workspace ||
							copy.isPersisted() ||
							copy.getSessionFile() !== undefined ||
							session.getActiveToolNames().length !== 0
						)
							reject();
					}
					checkCurrent();
					// The private transport supports one correlated, read-only Pi command.
					// No caller receives the session, services or a general command router.
					return Object.freeze({
						dispose,
						dispatch(command: unknown): ReadResponse {
							checkCurrent();
							if (!readCommand.Check(command)) reject();
							return {
								id: command.id,
								type: "response",
								command: "get_messages",
								success: true,
								data: { messages: structuredClone(session.messages) },
							};
						},
					});
				} catch {
					closeActive?.();
					busy = false;
					return reject();
				}
			}
			return Object.freeze({
				receipt,
				context: () => structuredClone(manager.buildSessionContext()),
				openReadOnlySession,
				async inspectSession(applicationRoot: string) {
					const reader = await openReadOnlySession(applicationRoot);
					try {
						return reader.dispatch({ id: "inspect", type: "get_messages" }).data.messages;
					} finally {
						reader.dispose();
					}
				},
				appendUserText(content: string) {
					closeActive?.();
					return manager.appendMessage({ role: "user", content, timestamp: Date.now() });
				},
				pendingEntries: () => structuredClone(manager.getEntries().slice(originalCount)),
			});
		} catch {
			// Parser diagnostics may contain private transcript excerpts.
			return reject();
		}
	};
}
