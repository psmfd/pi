import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

// PSMFD-Patch: psmfd-patch-012 (psmfd/pi#57) — a dialog awaited inside a
// session_start hook must be answerable over RPC. Before this patch the stdin
// reader attached only after session_start hooks completed, so the await
// deadlocked and pi exited 0 silently once the event loop drained.
//
// Spawns the BUILT cli (node dist/cli.js) with a hermetic HOME and a fixture
// extension, so it self-skips when dist/ has not been built. Keyless: the
// dialog round-trip happens before any model use.

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliPath = join(__dirname, "..", "dist", "cli.js");

const tempDirs: string[] = [];
let child: ChildProcess | null = null;

afterEach(() => {
	child?.kill("SIGKILL");
	child = null;
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

const FIXTURE = `
export default function sessionStartDialog(pi) {
	pi.on("session_start", async (_event, ctx) => {
		const ok = await ctx.ui.confirm("patch-012", "answerable during session_start?");
		ctx.ui.notify("confirm-resolved:" + ok, "info");
	});
}
`;

describe.skipIf(!existsSync(cliPath))("session_start dialog over RPC (psmfd-patch-012)", () => {
	test("is answerable, and the child survives until stdin EOF", async () => {
		const home = mkdtempSync(join(tmpdir(), "pi-p012-home-"));
		tempDirs.push(home);
		const fixturePath = join(home, "fixture.ts");
		writeFileSync(fixturePath, FIXTURE);

		const proc = spawn("node", [cliPath, "--mode", "rpc", "--extension", fixturePath], {
			cwd: home,
			env: {
				...process.env,
				HOME: home,
				PI_CODING_AGENT_DIR: join(home, "agent"),
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		child = proc;

		let stderr = "";
		proc.stderr?.on("data", (d) => {
			stderr += d.toString();
		});

		const exit = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
			proc.once("exit", (code, signal) => resolve({ code, signal }));
		});

		const notified = await new Promise<string>((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error(`timed out waiting for the dialog round-trip. stderr: ${stderr}`)),
				30_000,
			);
			exit.then((r) => {
				clearTimeout(timer);
				reject(
					new Error(
						`pi exited (code=${r.code} signal=${r.signal}) before the dialog round-trip completed ` +
							`— the psmfd/pi#57 silent-death mode. stderr: ${stderr}`,
					),
				);
			});
			const rl = readline.createInterface({ input: proc.stdout! });
			rl.on("line", (line) => {
				let frame: Record<string, unknown>;
				try {
					frame = JSON.parse(line);
				} catch {
					return;
				}
				if (frame.type !== "extension_ui_request") return;
				if (frame.method === "confirm") {
					proc.stdin?.write(
						`${JSON.stringify({ type: "extension_ui_response", id: frame.id, confirmed: true })}\n`,
					);
					return;
				}
				if (frame.method === "notify" && typeof frame.message === "string") {
					clearTimeout(timer);
					resolve(frame.message);
				}
			});
		});

		expect(notified).toBe("confirm-resolved:true");

		// Clean shutdown still works: EOF on stdin ends the process with 0.
		proc.stdin?.end();
		const result = await exit;
		expect(result.code).toBe(0);
	}, 60_000);
});

// FingerTrap #201 / #268: the RPC command rebound a session already bound by the runtime.
test("RPC binds extensions once per replacement and never on cancellation", async () => {
	const home = mkdtempSync(join(tmpdir(), "pi-rpc-rebind-"));
	tempDirs.push(home);
	const extension = join(home, "probe.mjs");
	writeFileSync(
		extension,
		`
		export default function probe(pi) {
			let cancel = true;
			pi.on("session_before_switch", (event) => {
				if (event.reason === "new" && cancel) {
					cancel = false;
					return { cancel: true };
				}
			});
			pi.on("session_start", (event, ctx) => ctx.ui.notify("start:" + event.reason));
		}
	`,
	);
	const proc = spawn(
		process.execPath,
		[
			"--import",
			new URL("../src/experimental/source-resolver.ts", import.meta.url).href,
			fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
			"--mode",
			"rpc",
			"--offline",
			"--no-extensions",
			"--extension",
			extension,
		],
		{
			cwd: home,
			env: { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, "agent"), PI_OFFLINE: "1" },
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	child = proc;
	const lines = readline.createInterface({ input: proc.stdout });
	const sessionPath = join(home, "saved.jsonl");
	const timestamp = new Date(0).toISOString();
	const entries = [
		{ type: "session", version: 3, id: "saved", cwd: home, timestamp },
		{
			type: "message",
			id: "user1",
			parentId: null,
			timestamp,
			message: { role: "user", content: "hello", timestamp: 0 },
		},
	];
	writeFileSync(sessionPath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	const commands = [
		{ type: "new_session" },
		{ type: "new_session" },
		{ type: "switch_session", sessionPath },
		{ type: "clone" },
		{ type: "fork", entryId: "user1" },
	];
	const starts: string[] = [];
	const expected = ["start:startup", "start:new", "start:resume", "start:fork", "start:fork"];
	let stderr = "";
	proc.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});
	const exit = new Promise<number | null>((resolve) => proc.once("exit", resolve));
	let index = 0;
	for await (const line of lines) {
		const frame = JSON.parse(line);
		if (frame.type === "extension_ui_request" && frame.method === "notify") starts.push(frame.message);
		if (frame.type === "response") {
			expect(frame.id).toBe(String(index));
			expect(frame.success, frame.error).toBe(true);
			expect(frame.data.cancelled).toBe(index === 0);
			expect(starts).toEqual(expected.slice(0, index + 1));
			index++;
		} else if (frame.type !== "hello") {
			continue;
		}
		if (index === commands.length) proc.stdin.end();
		else proc.stdin.write(`${JSON.stringify({ id: String(index), ...commands[index] })}\n`);
	}
	expect(await exit, stderr).toBe(0);
	expect(index).toBe(commands.length);
	expect(starts).toEqual(expected);
});
