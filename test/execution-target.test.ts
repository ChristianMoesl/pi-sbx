import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { afterEach } from "node:test";
import { spawn } from "node:child_process";
import { SBX_WORKER_SCRIPT, SbxTransport } from "../extensions/pi-sbx/transport.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import piSbxExtension, {
	hostApprovalMessage,
	withoutExecutionTarget,
} from "../extensions/pi-sbx/index.ts";

const ROUTED_TOOLS = ["bash", "edit", "find", "grep", "ls", "read", "write"] as const;

type Handler = (event: any, ctx: ExtensionCommandContext) => any;
type RegisteredTool = {
	parameters: { required?: string[]; properties: Record<string, any> };
	execute: (...args: any[]) => Promise<any>;
};

const harnesses: Harness[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.emit("session_shutdown", {});
});

interface Harness {
 requireSandbox(name:string):boolean;
	commands: Map<string, any>;
	notifications: string[];
	notificationTypes: Array<"info" | "warning" | "error" | undefined>;
	statuses: string[];
	entries: any[];
	tools: Map<string, RegisteredTool>;
	handlers: Map<string, Handler[]>;
	context: ExtensionCommandContext;
	confirmations: Array<{ title: string; message: string }>;
	setApproval(approved: boolean): void;
	emit(eventName: string, event: any): Promise<any[]>;
}

function createHarness(options: { sandbox?: boolean; sandboxNames?: string[]; hasUI?: boolean; activeTools?: string[]; host?: boolean; entries?: any[] } = {}): Harness {
	const entries: any[] = options.entries ?? (options.host
		? [{ type: "custom", customType: "pi-sbx-selection", data: { hostDisabled: true } }] : []);
	const commands = new Map<string, any>();
	const notifications: string[] = [];
	const notificationTypes: Harness["notificationTypes"] = [];
	const statuses: string[] = [];
	const tools = new Map<string, RegisteredTool>();
	const handlers = new Map<string, Handler[]>();
	const confirmations: Array<{ title: string; message: string }> = [];
	let approved = true;
	const sandbox = options.sandbox ?? true;

	const context = {
		hasUI: options.hasUI ?? true,
		mode: options.hasUI === false ? "print" : "tui",
		cwd: process.cwd(),
		sessionManager: { getBranch: () => entries },
		isIdle: () => false,
		waitForIdle: async () => { throw new Error("/sbx must not wait for agent idleness"); },
		abort: () => { throw new Error("/sbx must not abort the agent turn"); },
		ui: {
			theme: {
				fg: (_color: string, text: string) => text,
			},
			setStatus: (_key: string, text: string) => statuses.push(text),
			notify: (message: string, type?: "info" | "warning" | "error") => {
				notifications.push(message);
				notificationTypes.push(type);
			},
			select: async () => undefined,
			confirm: async (title: string, message: string) => {
				confirmations.push({ title, message });
				return approved;
			},
		},
	} as unknown as ExtensionCommandContext;

	const bus=new Map<string,Set<(data:unknown)=>void>>();
 const pi = {
        events:{
          on(channel:string,handler:(data:unknown)=>void){const listeners=bus.get(channel)??new Set();listeners.add(handler);bus.set(channel,listeners);return ()=>{listeners.delete(handler)}},
          emit(channel:string,data:unknown){for(const handler of bus.get(channel)??[])handler(data)},
        },
		registerTool(tool: RegisteredTool) {
			tools.set((tool as RegisteredTool & { name: string }).name, tool);
		},
		registerCommand(name: string, command: any) { commands.set(name, command); },
		on(eventName: string, handler: Handler) {
			const registered = handlers.get(eventName) ?? [];
			registered.push(handler);
			handlers.set(eventName, registered);
		},
		appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
		getActiveTools: () => options.activeTools ?? [...ROUTED_TOOLS],
		exec: async (_command: string,args:string[]) => ({
            code: 0,
            stdout: args.includes("version") ? '{"client":{"version":"v0.48.0"}}' : JSON.stringify(sandbox
				? (options.sandboxNames ?? ["test-sandbox"]).map((name) => ({ name, status: "running", workspaces: [process.cwd()] }))
				: []),
			stderr: "",
		}),
	} as unknown as ExtensionAPI;

	piSbxExtension(pi, {
		toolWaitMs: 10,
		pollIntervalMs: 20,
		createTransport: (_sandbox, _executable, onInitializing, onFailure) => new SbxTransport("test", process.cwd(), {
			onInitializing, onFailure,
			spawnWorker: () => spawn(process.execPath, ["-e", SBX_WORKER_SCRIPT], {
				env: { ...process.env, SBX_STARTUP_DIR: "" }, detached: true, stdio: ["pipe", "pipe", "pipe"],
			}),
		}),
	});

	const harness: Harness = {
        requireSandbox(name){let acknowledged=false;pi.events.emit("pi-sbx:require",{name,acknowledge:()=>{acknowledged=true}});return acknowledged},
		commands, notifications, notificationTypes, statuses, entries,
		tools,
		handlers,
		context,
		confirmations,
		setApproval(value) {
			approved = value;
		},
		async emit(eventName, event) {
			const results = [];
			for (const handler of handlers.get(eventName) ?? []) results.push(await handler(event, context));
			return results;
		},
	};
	harnesses.push(harness);
	return harness;
}

async function startHarness(harness: Harness): Promise<void> {
	await harness.emit("session_start", { reason: "startup" });
	// Let initial discovery settle; connection establishment remains asynchronous.
	await new Promise((resolve) => setTimeout(resolve, 0));
}

function toolCall(toolName: string, toolCallId: string, input: Record<string, unknown>) {
	return { toolName, toolCallId, input };
}

test("adds the optional execution_target enum to every routed tool", () => {
	const harness = createHarness();

	for (const name of ROUTED_TOOLS) {
		const schema = harness.tools.get(name)?.parameters;
		assert.ok(schema, `${name} is registered`);
		assert.deepEqual(schema.properties.execution_target.enum, ["sandbox", "host"]);
		assert.equal(schema.properties.execution_target.type, "string");
		assert.ok(!schema.required?.includes("execution_target"));
	}
});

test("removes execution_target before delegating to a built-in tool", () => {
	assert.deepEqual(withoutExecutionTarget({ path: "README.md", execution_target: "host" }), {
		path: "README.md",
	});
});

test("approval message shows the tool, cwd, and exact arguments without the routing parameter", () => {
	const message = hostApprovalMessage(
		"bash",
		{ command: "git status", timeout: 10, execution_target: "host" },
		"/work/repo",
	);

	assert.match(message, /Tool: bash/);
	assert.match(message, /Working directory: \/work\/repo/);
	assert.match(message, /"command": "git status"/);
	assert.match(message, /"timeout": 10/);
	assert.doesNotMatch(message, /execution_target/);
	assert.match(message, /outside the selected sbx sandbox/);
});

test("approves one exact host call and executes it on the host", async () => {
	const harness = createHarness();
	await startHarness(harness);
	const input = { path: "README.md", limit: 1, execution_target: "host" as const };

	const [gateResult] = await harness.emit("tool_call", toolCall("read", "approved-read", input));
	assert.equal(gateResult, undefined);
	assert.equal(harness.confirmations.length, 1);
	assert.equal(harness.confirmations[0]?.title, "Allow host execution?");

	const result = await harness.tools.get("read")?.execute(
		"approved-read",
		input,
		undefined,
		undefined,
		harness.context,
	);
	assert.match(result.content[0].text, /pi-sbx/);
});

test("routes every approved built-in tool to the host", async (t) => {
	const harness = createHarness();
	await startHarness(harness);
	const tempDirectory = await mkdtemp(path.join(tmpdir(), "pi-sbx-host-tools-"));
	t.after(() => rm(tempDirectory, { recursive: true, force: true }));
	const filePath = path.join(tempDirectory, "example.txt");

	const calls: Array<{ name: string; input: Record<string, unknown> }> = [
		{ name: "bash", input: { command: "printf pi-sbx-host-bash" } },
		{ name: "write", input: { path: filePath, content: "alpha\n" } },
		{ name: "edit", input: { path: filePath, edits: [{ oldText: "alpha", newText: "beta" }] } },
		{ name: "read", input: { path: filePath } },
		{ name: "grep", input: { pattern: "beta", path: filePath } },
		{ name: "find", input: { pattern: "*.txt", path: tempDirectory } },
		{ name: "ls", input: { path: tempDirectory } },
	];

	for (const [index, call] of calls.entries()) {
		const id = `host-${call.name}-${index}`;
		const input = { ...call.input, execution_target: "host" };
		const [gateResult] = await harness.emit("tool_call", toolCall(call.name, id, input));
		assert.equal(gateResult, undefined);
		const tool = harness.tools.get(call.name);
		assert.ok(tool);
		await tool.execute(id, input, undefined, undefined, harness.context);
	}

	assert.equal(await readFile(filePath, "utf8"), "beta\n");
	assert.equal(harness.confirmations.length, calls.length);
});

test("does not prompt for normal sandbox calls and allows extension tools on the host", async () => {
	const harness = createHarness();
	await startHarness(harness);

	const [defaultResult] = await harness.emit("tool_call", toolCall("read", "sandbox-default", { path: "README.md" }));
	const [explicitResult] = await harness.emit(
		"tool_call",
		toolCall("read", "sandbox-explicit", { path: "README.md", execution_target: "sandbox" }),
	);
	const [extensionResult] = await harness.emit("tool_call", toolCall("third_party", "extension", {}));

	assert.equal(defaultResult, undefined);
	assert.equal(explicitResult, undefined);
	assert.equal(extensionResult, undefined);
	assert.equal(harness.confirmations.length, 0);
});

test("blocks host execution when the user denies approval", async () => {
	const harness = createHarness();
	await startHarness(harness);
	harness.setApproval(false);

	const [result] = await harness.emit(
		"tool_call",
		toolCall("bash", "denied-bash", { command: "whoami", execution_target: "host" }),
	);

	assert.deepEqual(result, { block: true, reason: "Host execution was denied by the user." });
	assert.equal(harness.confirmations.length, 1);
});

test("fails closed when host approval cannot be displayed", async () => {
	const harness = createHarness({ hasUI: false });
	await startHarness(harness);

	const [result] = await harness.emit(
		"tool_call",
		toolCall("read", "headless-read", { path: "README.md", execution_target: "host" }),
	);

	assert.deepEqual(result, {
		block: true,
		reason: "Host execution requires user approval, but no interactive UI is available.",
	});
	assert.equal(harness.confirmations.length, 0);
});

test("rejects execution when the approved host arguments were changed", async () => {
	const harness = createHarness();
	await startHarness(harness);
	await harness.emit(
		"tool_call",
		toolCall("read", "changed-read", { path: "README.md", execution_target: "host" }),
	);

	const readTool = harness.tools.get("read");
	assert.ok(readTool);
	await assert.rejects(
		readTool.execute(
			"changed-read",
			{ path: "package.json", execution_target: "host" },
			undefined,
			undefined,
			harness.context,
		),
		/Host execution was not approved for this exact tool call/,
	);
});

test("does not ask for approval in explicitly restored host mode", async () => {
	const harness = createHarness({ host: true });
	await startHarness(harness);
	const input = { path: "README.md", limit: 1, execution_target: "host" as const };

	const [gateResult] = await harness.emit("tool_call", toolCall("read", "fallback-read", input));
	assert.equal(gateResult, undefined);
	assert.equal(harness.confirmations.length, 0);

	const result = await harness.tools.get("read")?.execute(
		"fallback-read",
		input,
		undefined,
		undefined,
		harness.context,
	);
	assert.match(result.content[0].text, /pi-sbx/);
});

test("reads Pi-discovered skills from the host while sandboxing is active", async (t) => {
	const harness = createHarness();
	await startHarness(harness);
	const skillDirectory = await mkdtemp(path.join(tmpdir(), "pi-sbx-discovered-skill-"));
	t.after(() => rm(skillDirectory, { recursive: true, force: true }));
	const skillFile = path.join(skillDirectory, "SKILL.md");
	await writeFile(skillFile, "# Discovered host skill\n");

	await harness.emit("before_agent_start", {
		systemPrompt: "base",
		systemPromptOptions: {
			cwd: process.cwd(),
			skills: [
				{
					name: "discovered-host-skill",
					description: "test skill",
					filePath: skillFile,
					baseDir: skillDirectory,
				},
			],
		},
	});

	const result = await harness.tools.get("read")?.execute(
		"discovered-skill-read",
		{ path: skillFile },
		undefined,
		undefined,
		harness.context,
	);
	assert.match(result.content[0].text, /Discovered host skill/);
	assert.equal(harness.confirmations.length, 0);
});

test("ordinary reads recognize discovered skill aliases without authorizing unrelated host files", async (t) => {
	// No sandbox transport: a successful read must use the discovered-skill exception.
	const harness = createHarness({ sandbox: false });
	await startHarness(harness);
	const root = await mkdtemp(path.join(tmpdir(), "pi-sbx-skill-alias-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const canonicalDirectory = path.join(root, "canonical");
	const advertisedDirectory = path.join(root, "advertised");
	await mkdir(canonicalDirectory);
	await symlink(canonicalDirectory, advertisedDirectory);
	await writeFile(path.join(canonicalDirectory, "SKILL.md"), "# Aliased host skill\n");
	await writeFile(path.join(canonicalDirectory, "reference.md"), "# Host skill reference\n");
	const unrelatedFile = path.join(root, "unrelated.txt");
	await writeFile(unrelatedFile, "unrelated host content\n");
	await harness.emit("before_agent_start", {
		systemPrompt: "base",
		systemPromptOptions: { skills: [{ filePath: path.join(advertisedDirectory, "SKILL.md"), baseDir: advertisedDirectory }] },
	});

	for (const [file, expected] of [["SKILL.md", /Aliased host skill/], ["reference.md", /Host skill reference/]] as const) {
		const input = { path: path.join(canonicalDirectory, file) };
		await harness.emit("tool_call", toolCall("read", file, input));
		const result = await harness.tools.get("read")!.execute(file, input);
		assert.match(result.content[0].text, expected);
	}
	assert.equal(harness.confirmations.length, 0);

	for (const file of [unrelatedFile, path.join(root, "sandbox-only.txt")]) {
		await assert.rejects(harness.tools.get("read")!.execute("sandbox-read", { path: file }), /Sandbox not ready/);
	}
	const hostInput = { path: unrelatedFile, execution_target: "host" };
	await assert.rejects(harness.tools.get("read")!.execute("host-read", hostInput), /not approved/);
	await harness.emit("tool_call", toolCall("read", "host-read", hostInput));
	assert.equal(harness.confirmations.length, 1);
	const result = await harness.tools.get("read")!.execute("host-read", hostInput);
	assert.match(result.content[0].text, /unrelated host content/);
});

test("describes connected, waiting and explicitly disabled sandboxing accurately", async () => {
	const extensionTools = Array.from({ length: 12 }, (_, index) => `host-tool-${String(index + 1).padStart(2, "0")}`);
	const sandboxed = createHarness({ activeTools: [...ROUTED_TOOLS, ...extensionTools] });
	await startHarness(sandboxed);
	for (let attempt = 0; sandboxed.statuses.at(-1) !== "sbx: test-sandbox" && attempt < 100; attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.equal(sandboxed.statuses.at(-1), "sbx: test-sandbox");
	assert.deepEqual(sandboxed.notifications, []);
	const [sandboxPrompt] = await sandboxed.emit("before_agent_start", { systemPrompt: "base" });
	assert.match(sandboxPrompt.systemPrompt, /Use "host" only when absolutely necessary/);
	assert.match(sandboxPrompt.systemPrompt, /requires explicit user approval and interrupts the user/);
	assert.match(sandboxPrompt.systemPrompt, /Load skills discovered by Pi.*with read and no execution_target/);
	assert.match(
		sandboxPrompt.systemPrompt,
		/Active extension tools that run on the host by default \(up to 10\): host-tool-01, host-tool-02, host-tool-03, host-tool-04, host-tool-05, host-tool-06, host-tool-07, host-tool-08, host-tool-09, host-tool-10\./,
	);
	assert.doesNotMatch(sandboxPrompt.systemPrompt, /host-tool-11|host-tool-12/);
	assert.doesNotMatch(sandboxPrompt.systemPrompt, /host by default.*\b(?:bash|read|write)\b/);

	const waiting = createHarness({ sandbox: false });
	await startHarness(waiting);
	const [waitingPrompt] = await waiting.emit("before_agent_start", { systemPrompt: "base" });
	assert.match(waitingPrompt.systemPrompt, /sandboxing enabled, waiting/);
	assert.match(waitingPrompt.systemPrompt, /never fall back to the host/);
	assert.match(waitingPrompt.systemPrompt, /Shell commands cannot see skill paths/);

	const fallback = createHarness({ host: true });
	await startHarness(fallback);
	const [fallbackPrompt] = await fallback.emit("before_agent_start", { systemPrompt: "base" });
	assert.doesNotMatch(fallbackPrompt.systemPrompt, /Use "host" only when absolutely necessary/);
	assert.match(fallbackPrompt.systemPrompt, /does not require approval in this mode/);
	assert.doesNotMatch(fallbackPrompt.systemPrompt, /Load skills discovered by Pi/);
});


test("missing sandbox blocks every routed tool and user bash, not explicit approved host calls", async () => {
	const harness = createHarness({ sandbox: false });
	await startHarness(harness);
	assert.equal(harness.notifications.length, 1);
	assert.match(harness.notifications[0]!, /Waiting for a sandbox.*\/sbx off/);
	assert.deepEqual(harness.notificationTypes, ["info"]);
	const calls = {
		bash: { command: "printf unsafe" }, read: { path: "README.md" },
		write: { path: "/never-write-this", content: "unsafe" },
		edit: { path: "/never-edit-this", edits: [{ oldText: "a", newText: "b" }] },
		ls: {}, find: { pattern: "*" }, grep: { pattern: "test" },
	};
	for (const name of ROUTED_TOOLS) {
		await assert.rejects(harness.tools.get(name)!.execute(name, calls[name]), /Sandbox not ready/);
	}
	const [bashHandler] = await harness.emit("user_bash", { command: "printf unsafe" });
	assert.ok(bashHandler.operations, "claim the command rather than allowing Pi's host fallback");
	await assert.rejects(bashHandler.operations.exec("printf unsafe", process.cwd(), { onData() {} }), /Sandbox not ready/);
	assert.equal(harness.notifications.length, 1, "no per-tool notifications");

	const input = { path: "README.md", limit: 1, execution_target: "host" };
	await assert.rejects(harness.tools.get("read")!.execute("unapproved", input), /not approved/);
	await harness.emit("tool_call", toolCall("read", "approved-waiting", input));
	assert.equal(harness.confirmations.length, 1);
	const result = await harness.tools.get("read")!.execute("approved-waiting", input);
	assert.match(result.content[0].text, /pi-sbx/);
});

test("slash-command text in a model bash call cannot disable sandboxing", async () => {
	const harness = createHarness();
	await startHarness(harness);
	await waitForSandbox(harness);
	assert.equal(harness.tools.has("sbx"), false, "the user command must not be a model tool");

	const output = await harness.tools.get("bash")!.execute("printed-command", { command: "printf '/sbx off\\n'" });
	assert.match(output.content[0].text, /\/sbx off/);
	await assert.rejects(harness.tools.get("bash")!.execute("shell-command", { command: "/sbx off" }));
	assert.equal(harness.statuses.at(-1), "sbx: test-sandbox");
	assert.equal(harness.entries.some(entry => entry.data?.hostDisabled === true), false);
	await assert.rejects(harness.tools.get("read")!.execute("unapproved-after-text", {
		path: "README.md", execution_target: "host",
	}), /not approved/);
});

test("sbx off immediately permits host execution and stops waiting", async () => {
	const harness = createHarness({ sandbox: false });
	await startHarness(harness);
	await harness.commands.get("sbx").handler("off", harness.context);
	assert.equal(harness.statuses.at(-1), "sbx: host (disabled)");
	const result = await harness.tools.get("read")!.execute("host-read", { path: "README.md", limit: 1 });
	assert.match(result.content[0].text, /pi-sbx/);
	assert.deepEqual(await harness.emit("user_bash", {}), [undefined]);
});


test("old automatic host-fallback records are not restored as user consent", async () => {
	const harness = createHarness({ sandbox: false, entries: [
		{ type: "custom", customType: "pi-sbx-selection", data: { hostFallback: true } },
	] });
	await startHarness(harness);
	assert.equal(harness.statuses.at(-1), "sbx: waiting for sandbox");
	await assert.rejects(harness.tools.get("read")!.execute("legacy", { path: "README.md" }), /Sandbox not ready/);
});

test("enabling sandboxing persists intent before readiness, including across session replacement", async () => {
	const harness = createHarness({ sandbox: false, host: true });
	await startHarness(harness);
	await harness.commands.get("sbx").handler("on", harness.context);
	assert.equal(harness.entries.at(-1).data.hostDisabled, false);
	await harness.emit("session_shutdown", {});
	await startHarness(harness);
	await assert.rejects(harness.tools.get("read")!.execute("reloaded", { path: "README.md" }), /Sandbox not ready/);
	assert.equal(harness.statuses.at(-1), "sbx: waiting for sandbox");
});

test("sbx off cancels waiting without waiting for the agent to become idle", async () => {
	const harness = createHarness({ sandbox: false });
	await startHarness(harness);
	(harness.context as any).waitForIdle = () => { throw new Error("must not await agent idleness"); };
	await harness.commands.get("sbx").handler("off", harness.context);
	assert.equal(harness.statuses.at(-1), "sbx: host (disabled)");
});

test("sbx lists sandboxes before host and maps every menu choice to the correct environment", async () => {
	for (const index of [0, 1, 2]) {
		const harness = createHarness({ host: true, sandboxNames: ["beta", "alpha"] });
		await startHarness(harness);
		harness.context.ui.select = async (title, labels) => {
			assert.equal(title, "Tool execution environment");
			assert.deepEqual(labels, ["alpha (running)", "beta (running)", "Host (disable sandboxing)"]);
			return labels[index];
		};
		await harness.commands.get("sbx").handler("", harness.context);
		if (index === 2) {
			assert.deepEqual(harness.entries.at(-1).data, { hostDisabled: true });
			assert.equal(harness.statuses.at(-1), "sbx: host (disabled)");
		} else {
			assert.equal(harness.entries.at(-1).data.name, index === 0 ? "alpha" : "beta");
			assert.notEqual(harness.statuses.at(-1), "sbx: host (disabled)");
		}
	}
});

test("sbx preserves the selected marker and leaves selection unchanged when the menu is dismissed", async () => {
	const harness = createHarness();
	await startHarness(harness);
	harness.context.ui.select = async (_title, labels) => {
		assert.deepEqual(labels, ["test-sandbox (running) • selected", "Host (disable sandboxing)"]);
		return undefined;
	};
	await harness.commands.get("sbx").handler("", harness.context);
	assert.ok(!harness.entries.some((entry) => entry.data?.hostDisabled === true));
	assert.notEqual(harness.statuses.at(-1), "sbx: host (disabled)");
});

async function waitForSandbox(harness: Harness, name = "test-sandbox"): Promise<void> {
	for (let attempt = 0; harness.statuses.at(-1) !== `sbx: ${name}` && attempt < 400; attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.equal(harness.statuses.at(-1), `sbx: ${name}`);
}

async function startRunningBash(harness: Harness, signal: AbortSignal) {
	const started = Promise.withResolvers<void>();
	let settled = false;
	const result = harness.tools.get("bash")!.execute("running", { command: "printf running; sleep 30" }, signal,
		(update: { content: Array<{ type: string; text?: string }> }) => {
			if (update.content.some((item) => item.type === "text" && item.text?.includes("running"))) started.resolve();
		}).then(
		(value) => { settled = true; return { value, error: undefined }; },
		(error: Error) => { settled = true; return { value: undefined, error }; },
	);
	await started.promise;
	return { result, settled: () => settled };
}

test("sbx opens and dismisses its menu while a sandbox tool is still running", { timeout: 5_000 }, async (t) => {
	const harness = createHarness();
	await startHarness(harness);
	await waitForSandbox(harness);
	const controller = new AbortController();
	t.after(() => controller.abort());
	const running = await startRunningBash(harness, controller.signal);
	let shown = false;
	harness.context.ui.select = async () => {
		shown = true;
		assert.equal(running.settled(), false);
		return undefined;
	};
	await harness.commands.get("sbx").handler("", harness.context);
	assert.equal(shown, true);
	assert.equal(running.settled(), false, "browsing must not close the worker");
	controller.abort();
	await running.result;
});

test("sbx selection, on, and off take effect during a running tool without replay", { timeout: 10_000 }, async (t) => {
	for (const action of ["", "on", "off"]) {
		const harness = createHarness({ sandboxNames: ["alpha", "beta"] });
		await startHarness(harness);
		await waitForSandbox(harness, "alpha");
		const controller = new AbortController();
		t.after(() => controller.abort());
		const running = await startRunningBash(harness, controller.signal);
		harness.context.ui.select = async (_title, labels) => labels[1];
		await harness.commands.get("sbx").handler(action, harness.context);
		const result = await running.result;
		assert.match(result.error?.message ?? "", /was closed/);
		assert.equal(controller.signal.aborted, false, "do not abort the agent's turn signal");
		if (action === "off") {
			assert.equal(harness.statuses.at(-1), "sbx: host (disabled)");
		} else {
			await waitForSandbox(harness, action === "on" ? "alpha" : "beta");
		}
		const next = await harness.tools.get("bash")!.execute("next", { command: "printf usable" });
		assert.equal(next.content[0].text, "usable");
	}
});

test("new commands and session changes dismiss a pending sbx menu and ignore its stale answer", async () => {
	for (const action of ["off", "on", "menu", "shutdown", "session-start"]) {
		const harness = createHarness({ host: true });
		await startHarness(harness);
		const shown = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<string | undefined>();
		let menuSignal: AbortSignal | undefined;
		harness.context.ui.select = async (_title, _labels, options) => {
			menuSignal = options?.signal;
			shown.resolve();
			return answer.promise;
		};
		const command = harness.commands.get("sbx").handler("", harness.context);
		await shown.promise;
		assert.ok(menuSignal, "pass the command's cancellation signal to the UI");
		assert.equal(menuSignal.aborted, false);
		harness.context.ui.select = async () => undefined;
		if (action === "shutdown") await harness.emit("session_shutdown", {});
		else if (action === "session-start") await startHarness(harness);
		else await harness.commands.get("sbx").handler(action === "menu" ? "" : action, harness.context);
		assert.equal(menuSignal.aborted, true);
		if (action === "on") await waitForSandbox(harness);
		const entries = harness.entries.length;
		const status = harness.statuses.at(-1);
		// Even if a UI implementation returns a choice after cancellation, ignore it.
		answer.resolve(action === "on" ? "Host (disable sandboxing)" : "test-sandbox (running)");
		await command;
		assert.equal(harness.entries.length, entries);
		assert.equal(harness.statuses.at(-1), status);
	}
});

test("launcher attachment cancels restored host mode and pins the required sandbox", async () => {
 const harness=createHarness({host:true,sandboxNames:["other-sandbox","required-sandbox"]});
 await startHarness(harness);
 assert.equal(harness.requireSandbox("required-sandbox"),true);
 // The transition is synchronous: a missing/not-yet-connected worker never returns host operations.
 const shell=(await harness.emit("user_bash",{}))[0];
 assert.ok(shell?.operations);
 await harness.commands.get("sbx").handler("off",harness.context);
 assert.equal((await harness.emit("user_bash",{}))[0],undefined);
 // Repeated declarations do not revoke deliberate host consent. /sbx on pins the required name.
 harness.requireSandbox("required-sandbox");
 assert.equal((await harness.emit("user_bash",{}))[0],undefined);
 await harness.commands.get("sbx").handler("on",harness.context);
 await new Promise(resolve=>setTimeout(resolve,100));
 assert.ok(harness.statuses.some(status=>status==="sbx: required-sandbox"));
});

test("a missing required sandbox never selects another matching sandbox", async () => {
 const harness=createHarness({host:true,sandboxNames:["other-sandbox"]});
 await startHarness(harness);
 harness.requireSandbox("missing-sandbox");
 await assert.rejects(harness.tools.get("bash")!.execute("required-call",{command:"echo must-not-run"}),/not ready/);
 assert.ok(!harness.statuses.some(status=>status==="sbx: other-sandbox"));
 const results=await harness.emit("tool_call",{toolName:"bash",toolCallId:"host-approved",input:{command:"true",execution_target:"host"}});
 assert.equal(results[0],undefined);
 assert.equal(harness.confirmations.length,1);
});
