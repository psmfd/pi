import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.ts";
import { createManagedHistoryReceiver } from "../qualification/managed-history.ts";

const selection = { profileId: "alpha", runtimeId: "pi-1", workspace: process.cwd(), sessionId: "session-1" };
const header = {
	type: "session",
	version: 3,
	id: selection.sessionId,
	cwd: selection.workspace,
	timestamp: new Date(0).toISOString(),
};
const first = {
	type: "message",
	id: "one",
	parentId: null,
	timestamp: header.timestamp,
	message: { role: "user", content: "private café", timestamp: 1 },
};
const second = { type: "session_info", id: "two", parentId: "one", name: "example", timestamp: header.timestamp };

function frame(...rows: unknown[]) {
	return Buffer.from(`${rows.map((row) => JSON.stringify(row)).join("\r\n")}\n`);
}

function describeBytes(bytes: Buffer) {
	return {
		...selection,
		length: bytes.length,
		digest: createHash("sha256").update(bytes).digest("hex").toUpperCase(),
	};
}

describe("managed history receiver", () => {
	it("preserves supported metadata and rejects malformed optional fields", () => {
		const tool = { name: "read", description: "Read", parameters: { type: "object" } };
		const system = {
			...first.message,
			role: "system",
			toolsAdded: [tool],
			toolsRemoved: [{ name: "old" }],
			sections: { intro: null },
		};
		const usage = {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			reasoning: 1,
			cacheWrite1h: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const block = { type: "text", text: "ok", textSignature: "signature" };
		const assistant = {
			role: "assistant",
			timestamp: 2,
			content: [block],
			provider: "fixture",
			model: "alpha",
			api: "fixture-stream",
			stopReason: "stop",
			responseId: "id",
			durationMs: 5,
			usage,
		};
		function restoreMessage(message: unknown) {
			const bytes = frame(header, { ...first, message });
			return createManagedHistoryReceiver(selection)(describeBytes(bytes), bytes).context().messages[0];
		}
		for (const message of [system, assistant]) expect(restoreMessage(message)).toEqual(message);
		for (const message of [
			{ ...system, toolsAdded: 1 },
			{ ...system, toolsAdded: [{ ...tool, parameters: null }] },
			{ ...system, toolsRemoved: [{}] },
			{ ...system, sections: { intro: false } },
			{ ...assistant, responseId: 1 },
			{ ...assistant, errorMessage: false },
			{ ...assistant, content: [{ ...block, textSignature: 1 }] },
			{ ...assistant, usage: { ...usage, reasoning: "1" } },
			{ ...assistant, usage: { ...usage, cacheWrite1h: -1 } },
			{ ...assistant, deferred: {} },
		])
			expect(() => restoreMessage(message)).toThrow("Managed history unavailable");
	});

	it("continues an actual Pi session without reopening or rewriting the source", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-history-"));
		try {
			const source = SessionManager.create(selection.workspace, dir, { id: selection.sessionId });
			source.appendModelChange("fixture", "alpha");
			source.appendThinkingLevelChange("off");
			source.appendMessage({ role: "system", content: "test", timestamp: 1 });
			source.appendMessage({ role: "user", content: [{ type: "text", text: "café" }], timestamp: 2 });
			const leaf = source.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "answer" }],
				timestamp: 3,
				provider: "fixture",
				api: "fixture-stream",
				model: "alpha",
				stopReason: "stop",
				usage: {
					input: 2,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 3,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
			const path = source.getSessionFile()!;
			const bytes = readFileSync(path);
			const descriptor = describeBytes(bytes);
			writeFileSync(path, "intervening change");
			const receive = createManagedHistoryReceiver(selection);
			const history = receive(descriptor, bytes);
			expect(history.receipt).toEqual(descriptor);
			expect(() => receive(descriptor, bytes)).toThrow("Managed history unavailable");
			bytes.fill(0);
			expect(history.context()).toEqual(source.buildSessionContext());
			expect(history.pendingEntries()).toEqual([]);
			const id = history.appendUserText("continue");
			expect(history.pendingEntries()).toMatchObject([{ id, parentId: leaf, message: { content: "continue" } }]);
			history.context().messages.length = 0;
			history.pendingEntries()[0].parentId = null;
			expect(history.context().messages.at(-1)).toMatchObject({ content: "continue" });
			expect(history.pendingEntries()[0].parentId).toBe(leaf);
			expect(readFileSync(path, "utf8")).toBe("intervening change");
			expect(readdirSync(dir)).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.each(["profileId", "runtimeId", "workspace", "sessionId"] as const)(
		"rejects a different %s and consumes the attempt",
		(key) => {
			const bytes = frame(header, first);
			const manifest = describeBytes(bytes);
			const receive = createManagedHistoryReceiver(selection);
			expect(() => receive({ ...manifest, [key]: `${manifest[key]}-other` }, bytes)).toThrow(
				"Managed history unavailable",
			);
			expect(() => receive(manifest, bytes)).toThrow("Managed history unavailable");
		},
	);

	it("rejects truncation, extra bytes, same-size changes and oversized input", () => {
		const bytes = frame(header, first);
		const manifest = describeBytes(bytes);
		const changed = frame(header, { ...first, message: { ...first.message, content: "changed café" } });
		expect(changed.byteLength).toBe(bytes.byteLength);
		for (const body of [bytes.subarray(0, -1), Buffer.concat([bytes, Buffer.from("\n")]), changed]) {
			expect(() => createManagedHistoryReceiver(selection)(manifest, body)).toThrow("Managed history unavailable");
		}
		const oversized = Buffer.alloc(8 * 1024 * 1024 + 1, 32);
		bytes.copy(oversized, 0, 0, bytes.length - 1);
		expect(() => createManagedHistoryReceiver(selection)(describeBytes(oversized), oversized)).toThrow(
			"Managed history unavailable",
		);
	});

	it("rejects corrupt or ambiguous history before issuing a receipt", () => {
		for (const body of [
			frame(header),
			frame(first),
			frame({ ...header, version: 2 }, first),
			frame({ ...header, id: "other" }, first),
			frame({ ...header, cwd: tmpdir() }, first),
			frame({ ...header, parentSession: "/outside" }, first),
			frame(header, first, header),
			frame(header, first, first),
			frame(header, first, { ...second, parentId: null }),
			frame(header, first, { ...second, parentId: "two" }),
			frame(header, second, first),
			frame(header, first, { ...second, parentId: "missing" }),
			frame(header, first, { ...second, type: "unknown" }),
			frame(header, first, { ...second, type: "compaction" }),
			frame(header, { ...first, message: { role: "user", timestamp: 1, content: [{ type: "toolCall" }] } }),
			frame(header, { ...first, message: null }),
			frame(header, { ...first, message: { role: "user", timestamp: 1, content: [null] } }),
			Buffer.concat([frame(header, first), Buffer.from('{"private":')]),
			Buffer.from(frame(header, first).toString(), "latin1"),
		]) {
			expect(() => createManagedHistoryReceiver(selection)(describeBytes(body), body)).toThrow(
				/^Managed history unavailable\. Refresh sessions\.$/,
			);
		}
	});

	it("never retries an interrupted delivery", () => {
		const receive = createManagedHistoryReceiver(selection);
		const bytes = frame(header, first, second);
		const descriptor = describeBytes(bytes);
		expect(() => receive(descriptor, bytes, AbortSignal.abort())).toThrow();
		expect(() => receive(descriptor, bytes)).toThrow("Managed history unavailable");
		expect(createManagedHistoryReceiver(selection)(descriptor, bytes).receipt).toEqual(descriptor);
	});
});
