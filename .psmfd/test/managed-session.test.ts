import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../../packages/coding-agent/src/core/agent-session.ts";
import { AuthStorage } from "../../packages/coding-agent/src/core/auth-storage.ts";
import { DefaultResourceLoader } from "../../packages/coding-agent/src/core/resource-loader.ts";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.ts";
import { createManagedHistoryReceiver } from "../qualification/managed-history.ts";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "pi-offline-session-"));
	roots.push(root);
	const workspace = join(root, "workspace");
	mkdirSync(workspace);
	return { root, workspace };
}

function receive(workspace: string, profileId: string, signal?: AbortSignal, withModel = false) {
	const selection = { workspace, profileId, runtimeId: "pi-1", sessionId: "same-id" };
	const timestamp = new Date(0).toISOString();
	const header = { type: "session", version: 3, id: selection.sessionId, cwd: workspace, timestamp };
	const message = { role: "user", content: profileId + " café", timestamp: 1 };
	const model = {
		type: "model_change",
		id: "model",
		parentId: null,
		timestamp,
		provider: "openai",
		modelId: "unavailable",
	};
	const entry = { type: "message", id: "one", parentId: withModel ? model.id : null, timestamp, message };
	const payload = Buffer.from(
		[header, ...(withModel ? [model] : []), entry].map((row) => JSON.stringify(row)).join("\n"),
	);
	const digest = createHash("sha256").update(payload).digest("hex").toUpperCase();
	return createManagedHistoryReceiver(selection)({ ...selection, digest, length: payload.length }, payload, signal);
}

// FingerTrap #201. The two profiles deliberately share a workspace and session ID.
describe("offline managed session binding", () => {
	it("restores isolated sessions without persisting startup metadata or importing operator configuration", async () => {
		const { root, workspace } = fixture();
		const implicit = () => {
			throw new Error("Unexpected implicit resource access");
		};
		vi.spyOn(SettingsManager, "create").mockImplementation(implicit);
		vi.spyOn(AuthStorage, "create").mockImplementation(implicit);
		vi.spyOn(DefaultResourceLoader.prototype, "reload").mockImplementation(implicit);
		const dispose = vi.spyOn(AgentSession.prototype, "dispose");
		await Promise.all(
			["alpha", "beta"].map(async (id) => {
				const history = receive(workspace, id);
				const expected = history.context().messages;
				const messages = await history.inspectSession(root);
				expect(messages).toEqual(expected);
				expect(messages[0]).toMatchObject({ content: id + " café" });
				messages.length = 0;
				expect(history.context().messages).toEqual(expected);
				expect(history.pendingEntries()).toEqual([]);
				history.appendUserText("next");
				expect(history.pendingEntries()).toMatchObject([{ parentId: "one" }]);
				await expect(history.inspectSession(root)).rejects.toThrow("Managed history unavailable");
			}),
		);
		expect(dispose).toHaveBeenCalledTimes(2);
		expect(readdirSync(root, { recursive: true })).toEqual(["workspace"]);
	});

	it("discards the inspection if a proposal arrives during startup", async () => {
		const { root, workspace } = fixture();
		const history = receive(workspace, "alpha");
		const pending = history.inspectSession(root);
		history.appendUserText("next");
		await expect(pending).rejects.toThrow("Managed history unavailable");
		expect(history.pendingEntries()).toMatchObject([{ parentId: "one" }]);
	});

	it("rejects cancellation, relative roots and escaped profile IDs before startup", async () => {
		const { root, workspace } = fixture();
		const controller = new AbortController();
		const cancelled = receive(workspace, "alpha", controller.signal);
		controller.abort();
		const auth = vi.spyOn(AuthStorage, "inMemory");
		await expect(cancelled.inspectSession(root)).rejects.toThrow("Managed history unavailable");
		await expect(receive(workspace, "alpha").inspectSession("relative")).rejects.toThrow(
			"Managed history unavailable",
		);
		await expect(receive(workspace, "../beta").inspectSession(root)).rejects.toThrow("Managed history unavailable");
		expect(auth).not.toHaveBeenCalled();
	});
});

// FingerTrap #201. A private pipe lives only as long as its selected history.
describe("persistent read-only RPC", () => {
	it("uses one session for repeated reads, limits commands and invalidates a closed handle", async () => {
		const { root, workspace } = fixture();
		const history = receive(workspace, "alpha");
		const dispose = vi.spyOn(AgentSession.prototype, "dispose");
		const getter = vi.spyOn(AgentSession.prototype, "messages", "get");
		const opening = history.openReadOnlySession(root);
		await expect(history.openReadOnlySession(root)).rejects.toThrow();
		const reader = await opening;
		const command = { type: "get_messages", id: "first" };
		try {
			const first = reader.dispatch(command);
			expect(first).toEqual({
				type: "response",
				command: "get_messages",
				id: "first",
				success: true,
				data: { messages: history.context().messages },
			});
			const session = getter.mock.contexts.at(-1);
			expect(session).toBeInstanceOf(AgentSession);
			first.data.messages.length = 0;
			for (const invalid of [
				null,
				{},
				{ type: "prompt", id: "x" },
				{ ...command, sessionId: "other" },
				{ ...command, id: "" },
				{ ...command, id: "a".repeat(129) },
			]) {
				expect(() => reader.dispatch(invalid)).toThrow("Managed history unavailable");
			}
			const second = reader.dispatch({ ...command, id: "second" });
			expect(second.id).toBe("second");
			expect(second.data.messages).toEqual(history.context().messages);
			expect(getter.mock.contexts.at(-1)).toBe(session);
			expect(dispose).not.toHaveBeenCalled();
		} finally {
			reader.dispose();
		}
		reader.dispose();
		expect(dispose).toHaveBeenCalledTimes(1);
		expect(() => reader.dispatch(command)).toThrow();
	});

	it.each(["abort", "proposal"])("revokes an open reader on %s without affecting its sibling", async (cause) => {
		const { root, workspace } = fixture();
		const controller = new AbortController();
		const alpha = receive(workspace, "alpha", controller.signal);
		const beta = receive(workspace, "beta");
		const first = await alpha.openReadOnlySession(root);
		const second = await beta.openReadOnlySession(root);
		const command = { type: "get_messages", id: "read" };
		try {
			if (cause === "abort") controller.abort();
			else alpha.appendUserText("new");
			expect(() => first.dispatch(command)).toThrow();
			expect(second.dispatch(command).data.messages).toEqual(beta.context().messages);
		} finally {
			first.dispose();
			second.dispose();
		}
	});
});

// FingerTrap #201. Exercise AgentSession.prompt on a copy of verified history.
describe("offline writable turn", () => {
	it("keeps simultaneous same-ID turns separate and drops all unpublished changes on reopen", async () => {
		const { root, workspace } = fixture();
		const dispose = vi.spyOn(AgentSession.prototype, "dispose");
		const prompt = vi.spyOn(AgentSession.prototype, "prompt");
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No network"));
		const results = await Promise.allSettled(
			["alpha", "beta"].map(async (id) => {
				const history = receive(workspace, id, undefined, true);
				const original = history.context().messages;
				const turn = await history.runOfflineTurn(root);
				expect(turn[0]).toEqual(original[0]);
				expect(turn.slice(-2)).toMatchObject([
					{ role: "user", content: [{ type: "text", text: "Offline turn" }] },
					{
						role: "assistant",
						provider: "faux",
						stopReason: "stop",
						content: [{ type: "text", text: "Offline reply" }],
					},
				]);
				expect(history.pendingEntries()).toEqual([]);
				expect(history.context().messages).toEqual(original);
				await expect(history.runOfflineTurn(root)).rejects.toThrow("Managed history unavailable");
				expect(await history.inspectSession(root)).toEqual(original);
			}),
		);
		for (const result of results) {
			if (result.status === "rejected") throw result.reason;
		}
		expect(prompt).toHaveBeenCalledTimes(2);
		expect(dispose).toHaveBeenCalledTimes(4);
		expect(fetch).not.toHaveBeenCalled();
		expect(readdirSync(root, { recursive: true })).toEqual(["workspace"]);
	});

	it("never upgrades a reader or starts a turn on a stale selection", async () => {
		const { workspace, root } = fixture();
		const history = receive(workspace, "alpha");
		const prompt = vi.spyOn(AgentSession.prototype, "prompt");
		const reader = await history.openReadOnlySession(root);
		try {
			await expect(history.runOfflineTurn(root)).rejects.toThrow();
			expect(() => reader.dispatch({ type: "prompt", id: "x" })).toThrow();
			expect(reader.dispatch({ type: "get_messages", id: "x" }).data.messages).toEqual(history.context().messages);
		} finally {
			reader.dispose();
		}
		const pending = history.runOfflineTurn(root);
		await expect(history.openReadOnlySession(root)).rejects.toThrow();
		history.appendUserText("change");
		await expect(pending).rejects.toThrow("Managed history unavailable");
		expect(history.pendingEntries()).toMatchObject([{ parentId: "one" }]);
		expect(prompt).not.toHaveBeenCalled();
	});

	it("sanitizes prompt failure and releases the session without replay", async () => {
		const { workspace, root } = fixture();
		const history = receive(workspace, "alpha");
		const dispose = vi.spyOn(AgentSession.prototype, "dispose");
		const prompt = vi.spyOn(AgentSession.prototype, "prompt").mockRejectedValueOnce(new Error("private text"));
		await expect(history.runOfflineTurn(root)).rejects.toThrow(/^Managed history unavailable\. Refresh sessions\.$/);
		await expect(history.runOfflineTurn(root)).rejects.toThrow();
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(dispose).toHaveBeenCalledTimes(1);
		expect(history.pendingEntries()).toEqual([]);
		expect(await history.inspectSession(root)).toEqual(history.context().messages);
	});

	it("discards a completed reply if cancelled before delivery", async () => {
		const { workspace, root } = fixture();
		const controller = new AbortController();
		const history = receive(workspace, "alpha", controller.signal);
		const dispose = vi.spyOn(AgentSession.prototype, "dispose");
		const prompt = AgentSession.prototype.prompt;
		vi.spyOn(AgentSession.prototype, "prompt").mockImplementationOnce(async function (this: AgentSession, text) {
			await prompt.call(this, text);
			controller.abort();
		});
		await expect(history.runOfflineTurn(root)).rejects.toThrow("Managed history unavailable");
		expect(controller.signal.aborted).toBe(true);
		expect(dispose).toHaveBeenCalledTimes(1);
		expect(history.pendingEntries()).toEqual([]);
	});
});
