import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type BashOperations,
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	createWriteTool,
	DEFAULT_MAX_BYTES,
	type EditOperations,
	type FindOperations,
	formatSize,
	type GrepToolDetails,
	type GrepToolInput,
	type LsOperations,
	type ReadOperations,
	truncateHead,
	truncateLine,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { resolveSbxExecutable } from "./cli.ts";
import { discoverSandboxes } from "./discovery.ts";
import { SandboxConnection, type ConnectionOptions, type SandboxList } from "./connection.ts";
import { WorkspacePaths } from "./paths.ts";
import { type DiscoveredSkillPath, resolveHostSkillReadPath } from "./skill-access.ts";
import { SbxTransport, type SbxExecOptions, type SbxExecResult } from "./transport.ts";

const STATUS_ID = "pi-sbx";
const STATE_ENTRY = "pi-sbx-selection";
const ROUTED_TOOLS = new Set(["bash", "edit", "find", "grep", "ls", "read", "write"]);
const DEFAULT_COMMAND_TIMEOUT_SECONDS = 60;
const DEFAULT_GREP_LIMIT = 100;
const MAX_HOST_TOOL_NAMES = 10;
const SKILL_READ_GUIDANCE =
	"Load skills discovered by Pi, including their supporting files, with read and no execution_target; read serves them from the host without approval. Shell commands cannot see skill paths.";
const EXECUTION_TARGET_DESCRIPTION =
	'Where to execute this tool call. Omit this or use "sandbox" normally. Use "host" only when sandbox execution cannot perform the operation; host execution requires user approval while sandboxing is active.';

export type ExecutionTarget = "sandbox" | "host";

type WithExecutionTarget<T> = T & { execution_target?: ExecutionTarget };

interface SelectionState {
	name?: string;
	hostDisabled?: boolean;
}

export function withExecutionTarget<T extends Type.TProperties>(schema: Type.TObject<T>) {
	return Type.Object({
		...schema.properties,
		execution_target: Type.Optional(
			Type.Unsafe<ExecutionTarget>({
				type: "string",
				enum: ["sandbox", "host"],
				description: EXECUTION_TARGET_DESCRIPTION,
			}),
		),
	});
}

export function withoutExecutionTarget<T extends { execution_target?: ExecutionTarget }>(
	params: T,
): Omit<T, "execution_target"> {
	const { execution_target: _executionTarget, ...toolParams } = params;
	return toolParams;
}

function hostRequestFingerprint(toolName: string, input: Record<string, unknown>): string {
	return JSON.stringify([toolName, withoutExecutionTarget(input as WithExecutionTarget<Record<string, unknown>>)]);
}

export function hostApprovalMessage(toolName: string, input: Record<string, unknown>, cwd: string): string {
	return [
		`Tool: ${toolName}`,
		`Working directory: ${cwd}`,
		"",
		"Arguments:",
		JSON.stringify(withoutExecutionTarget(input as WithExecutionTarget<Record<string, unknown>>), null, 2),
		"",
		"This operation will run outside the selected sbx sandbox with the host process's permissions and environment.",
	].join("\n");
}

function commandError(command: string[], result: SbxExecResult): Error {
	const detail = result.stderr.toString().trim() || result.stdout.toString().trim();
	return new Error(detail || `${command[0] ?? "command"} exited with code ${result.exitCode}`);
}

async function successfulExec(
	transport: SbxTransport,
	cwd: string,
	command: string[],
	options?: SbxExecOptions,
): Promise<SbxExecResult> {
	const result = await transport.execute(cwd, command, options);
	if (result.exitCode !== 0) throw commandError(command, result);
	return result;
}

function createSbxReadOps(transport: SbxTransport, cwd: string): ReadOperations {
	return {
		readFile: async (filePath) =>
			(await successfulExec(transport, cwd, ["sh", "-c", 'cat -- "$1"', "sbx-read", transport.toSandboxPath(filePath)])).stdout,
		access: async (filePath) => {
			await successfulExec(transport, cwd, ["sh", "-c", 'test -r "$1"', "sbx-read", transport.toSandboxPath(filePath)]);
		},
		detectImageMimeType: async (filePath) => {
			const result = await transport.execute(cwd, ["file", "--mime-type", "-b", transport.toSandboxPath(filePath)]);
			if (result.exitCode !== 0) return null;
			const mimeType = result.stdout.toString().trim();
			return ["image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp"].includes(mimeType)
				? mimeType
				: null;
		},
	};
}

function createSbxWriteOps(transport: SbxTransport, cwd: string): WriteOperations {
	return {
		mkdir: async (dirPath) => {
			await successfulExec(transport, cwd, ["mkdir", "-p", "--", transport.toSandboxPath(dirPath)]);
		},
		writeFile: async (filePath, content) => {
			await successfulExec(transport, cwd, ["sh", "-c", 'cat > "$1"', "sbx-write", transport.toSandboxPath(filePath)], { input: content });
		},
	};
}

function createSbxEditOps(transport: SbxTransport, cwd: string): EditOperations {
	const read = createSbxReadOps(transport, cwd);
	const write = createSbxWriteOps(transport, cwd);
	return {
		readFile: read.readFile,
		writeFile: write.writeFile,
		access: async (filePath) => {
			await successfulExec(transport, cwd, ["sh", "-c", 'test -r "$1" && test -w "$1"', "sbx-edit", transport.toSandboxPath(filePath)]);
		},
	};
}

export function createSandboxBashCommand(command: string): string[] {
	return ["bash", "-lc", command];
}

function createSbxBashOps(transport: SbxTransport): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout }) => {
			const result = await transport.execute(cwd, createSandboxBashCommand(command), {
				onStdout: onData,
				onStderr: onData,
				signal,
				timeoutSeconds: timeout ?? 0,
			});
			return { exitCode: result.exitCode };
		},
	};
}

function createSbxLsOps(transport: SbxTransport, cwd: string): LsOperations {
	const directoryCache = new Map<string, boolean>();
	return {
		exists: async (filePath) => {
			const result = await transport.execute(cwd, ["sh", "-c", 'test -e "$1"', "sbx-ls", transport.toSandboxPath(filePath)]);
			return result.exitCode === 0;
		},
		stat: async (filePath) => {
			let isDirectory = directoryCache.get(filePath);
			if (isDirectory === undefined) {
				const result = await transport.execute(cwd, ["sh", "-c", 'test -d "$1"', "sbx-ls", transport.toSandboxPath(filePath)]);
				isDirectory = result.exitCode === 0;
				directoryCache.set(filePath, isDirectory);
			}
			return { isDirectory: () => isDirectory };
		},
		readdir: async (dirPath) => {
			const script = [
				'root=$1',
				'for entry in "$root"/* "$root"/.[!.]* "$root"/..?*; do',
				'  if [ -e "$entry" ] || [ -L "$entry" ]; then',
				'    name=${entry##*/}',
				'    if [ -d "$entry" ]; then kind=d; else kind=f; fi',
				'    printf "%s\\0%s\\0" "$name" "$kind"',
				'  fi',
				'done',
			].join("\n");
			const result = await successfulExec(transport, cwd, ["sh", "-c", script, "sbx-ls", transport.toSandboxPath(dirPath)]);
			const fields = result.stdout.toString().split("\0");
			fields.pop();
			const entries: Array<{ name: string; directory: boolean }> = [];
			for (let index = 0; index < fields.length; index += 2) {
				const name = fields[index];
				if (name === undefined) continue;
				entries.push({ name, directory: fields[index + 1] === "d" });
			}
			for (const entry of entries) directoryCache.set(path.join(dirPath, entry.name), entry.directory);
			return entries.map((entry) => entry.name);
		},
	};
}

function matchesToolGlob(relativePath: string, pattern: string): boolean {
	const normalized = pattern.replaceAll("\\", "/");
	if (normalized.includes("/")) {
		return path.posix.matchesGlob(relativePath, normalized) || path.posix.matchesGlob(relativePath, `**/${normalized}`);
	}
	return path.posix.matchesGlob(path.posix.basename(relativePath), normalized);
}

function createSbxFindOps(transport: SbxTransport, sessionCwd: string): FindOperations {
	return {
		exists: async (filePath) => {
			const result = await transport.execute(sessionCwd, ["sh", "-c", 'test -e "$1"', "sbx-find", transport.toSandboxPath(filePath)]);
			return result.exitCode === 0;
		},
		glob: async (pattern, cwd, options) => {
			const sandboxCwd = transport.toSandboxPath(cwd);
			const result = await transport.execute(cwd, [
				"rg",
				"--files",
				"--hidden",
				"--glob",
				"!.git",
				"--glob",
				"!**/.git/**",
				"--glob",
				"!**/node_modules/**",
				sandboxCwd,
			]);
			if (result.exitCode !== 0 && result.exitCode !== 1) throw commandError(["rg"], result);
			const matches: string[] = [];
			for (const filePath of result.stdout.toString().split("\n")) {
				if (!filePath) continue;
				const relativePath = path.posix.relative(sandboxCwd, filePath);
				if (matchesToolGlob(relativePath, pattern)) matches.push(path.join(cwd, relativePath));
				if (matches.length >= options.limit) break;
			}
			return matches;
		},
	};
}

function formatGrepPath(searchPath: string, filePath: string, isDirectory: boolean): string {
	if (!isDirectory) return path.posix.basename(filePath);
	const relativePath = path.posix.relative(searchPath, filePath);
	return relativePath && !relativePath.startsWith("..") ? relativePath : filePath;
}

async function executeSbxGrep(
	transport: SbxTransport,
	cwd: string,
	params: GrepToolInput,
	signal?: AbortSignal,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: GrepToolDetails | undefined }> {
	const searchPath = transport.toSandboxPath(path.resolve(cwd, params.path ?? "."));
	const directoryResult = await transport.execute(cwd, ["sh", "-c", 'test -d "$1"', "sbx-grep", searchPath], {
		signal,
	});
	const isDirectory = directoryResult.exitCode === 0;
	const contextLines = params.context && params.context > 0 ? params.context : 0;
	const effectiveLimit = Math.max(1, params.limit ?? DEFAULT_GREP_LIMIT);
	const args = ["rg", "--json", "--line-number", "--color=never", "--hidden"];
	if (params.ignoreCase) args.push("--ignore-case");
	if (params.literal) args.push("--fixed-strings");
	if (params.glob) args.push("--glob", params.glob);
	if (contextLines > 0) args.push("--context", String(contextLines));
	args.push("--", params.pattern, searchPath);
	const result = await transport.execute(cwd, args, { signal, timeoutSeconds: DEFAULT_COMMAND_TIMEOUT_SECONDS });
	if (result.exitCode !== 0 && result.exitCode !== 1) throw commandError(args, result);

	type Record = { filePath: string; line: number; text: string; match: boolean };
	const records = new Map<string, Record>();
	const matches: Record[] = [];
	for (const line of result.stdout.toString().split("\n")) {
		if (!line) continue;
		let event: { type?: string; data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } } };
		try {
			event = JSON.parse(line) as typeof event;
		} catch {
			continue;
		}
		if (event.type !== "match" && event.type !== "context") continue;
		const filePath = event.data?.path?.text;
		const lineNumber = event.data?.line_number;
		const text = event.data?.lines?.text;
		if (!filePath || typeof lineNumber !== "number" || typeof text !== "string") continue;
		const record = { filePath, line: lineNumber, text: text.replace(/\r?\n$/, ""), match: event.type === "match" };
		records.set(`${filePath}\0${lineNumber}`, record);
		if (record.match) matches.push(record);
	}

	if (matches.length === 0) return { content: [{ type: "text", text: "No matches found" }], details: undefined };

	const outputLines: string[] = [];
	let linesTruncated = false;
	for (const match of matches.slice(0, effectiveLimit)) {
		const start = contextLines > 0 ? Math.max(1, match.line - contextLines) : match.line;
		const end = contextLines > 0 ? match.line + contextLines : match.line;
		for (let lineNumber = start; lineNumber <= end; lineNumber++) {
			const record = records.get(`${match.filePath}\0${lineNumber}`);
			if (!record) continue;
			const truncated = truncateLine(record.text.replace(/\r/g, ""));
			if (truncated.wasTruncated) linesTruncated = true;
			const separator = lineNumber === match.line ? ":" : "-";
			outputLines.push(`${formatGrepPath(searchPath, match.filePath, isDirectory)}${separator}${lineNumber}${separator} ${truncated.text}`);
		}
	}

	const truncation = truncateHead(outputLines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
	const details: GrepToolDetails = {};
	const notices: string[] = [];
	if (matches.length > effectiveLimit) {
		details.matchLimitReached = effectiveLimit;
		notices.push(`${effectiveLimit} matches limit reached`);
	}
	if (linesTruncated) {
		details.linesTruncated = true;
		notices.push("long lines truncated");
	}
	if (truncation.truncated) {
		details.truncation = truncation;
		notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
	}
	const output = notices.length > 0 ? `${truncation.content}\n\n[${notices.join(". ")}]` : truncation.content;
	return { content: [{ type: "text", text: output }], details: Object.keys(details).length > 0 ? details : undefined };
}

// Injectable dependencies keep lifecycle tests isolated from real SBX resources.
type ConnectionOverrides = Partial<Omit<ConnectionOptions, "onChange" | "notify">>;

export default function piSbxExtension(pi: ExtensionAPI, overrides: ConnectionOverrides = {}) {
	const cwd = process.cwd();
	const localRead = createReadTool(cwd);
	const localWrite = createWriteTool(cwd);
	const localEdit = createEditTool(cwd);
	const localBash = createBashTool(cwd);
	const localLs = createLsTool(cwd);
	const localFind = createFindTool(cwd);
	const localGrep = createGrepTool(cwd);
	let requiredName = process.env.PI_SBX_REQUIRED_SANDBOX?.trim() || undefined;
 let selectedName: string | undefined = requiredName;
	let context: ExtensionContext | undefined;
	let commandController = new AbortController();
	let sessionGeneration = 0;
	let discoveredSkills: DiscoveredSkillPath[] = [];
	const approvedHostCalls = new Map<string, string>();
	const connection = new SandboxConnection({
		discover: async (signal, timeoutMs) => {
			const executable = resolveSbxExecutable();
			return { executable, sandboxes: await discoverSandboxes(pi.exec.bind(pi), executable, cwd, undefined, { signal, timeoutMs }) };
		},
		createTransport: (sandbox, executable, onInitializing, onFailure) => new SbxTransport(sandbox.name, cwd, {
			executable, paths: new WorkspacePaths(sandbox.mounts), onInitializing, onFailure,
		}),
		...overrides,
		onChange: (state) => {
			if (state.sandbox) selectedName = state.sandbox.name;
			if (state.phase === "ready") pi.appendEntry<SelectionState>(STATE_ENTRY, { name: state.sandbox!.name });
			updateStatus();
		},
		notify: (message, type) => context?.ui.notify(message, type),
	});

	function restoredSelection(ctx: ExtensionContext): SelectionState | undefined {
		let restored: SelectionState | undefined;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== STATE_ENTRY) continue;
			const data = entry.data as SelectionState | undefined;
			if (data?.hostDisabled === true) restored = { hostDisabled: true };
			else if (typeof data?.name === "string") restored = { name: data.name };
			else if (data?.hostDisabled === false) restored = {};
		}
		return restored;
	}

	function updateStatus(): void {
		if (!context) return;
		const { phase, sandbox } = connection.state;
		const label = phase === "ready" ? sandbox!.name
			: phase === "host" ? "host (disabled)"
			: phase === "waiting" ? "waiting for sandbox"
			: `${phase}${sandbox ? `: ${sandbox.name}` : ""}`;
		context.ui.setStatus(STATUS_ID, context.ui.theme.fg(phase === "ready" ? "muted" : "warning", `sbx: ${label}`));
	}

	function useHostFallback(ctx: ExtensionContext): void {
		connection.host();
		pi.appendEntry<SelectionState>(STATE_ENTRY, { hostDisabled: true });
		ctx.ui.notify("Sandboxing disabled for this session; tool calls now run on the host.", "info");
	}

	function startSandbox(preferredName?: string, list?: SandboxList): void {
        preferredName=requiredName ?? preferredName;
		// Persist intent before connecting. Reload during a failed/pending /sbx on
		// must not restore an earlier explicit host choice.
		pi.appendEntry<SelectionState>(STATE_ENTRY, { hostDisabled: false, name: preferredName });
		connection.start(preferredName, list);
	}

	function requireApprovedHostExecution(toolName: string, id: string, params: Record<string, unknown>): void {
		if (connection.state.phase === "host") return;
		const approvedFingerprint = approvedHostCalls.get(id);
		approvedHostCalls.delete(id);
		if (approvedFingerprint !== hostRequestFingerprint(toolName, params)) {
			throw new Error("Host execution was not approved for this exact tool call.");
		}
	}

	pi.registerTool({
		...localRead,
		label: "read (sbx/host)",
		parameters: withExecutionTarget(localRead.parameters),
		async execute(id, params, signal, onUpdate) {
			const toolParams = withoutExecutionTarget(params);
			if (params.execution_target === "host") {
				requireApprovedHostExecution(localRead.name, id, params);
				return localRead.execute(id, toolParams, signal, onUpdate);
			}
			const hostSkillPath = await resolveHostSkillReadPath(toolParams.path, cwd, discoveredSkills);
			if (hostSkillPath) {
				return localRead.execute(id, { ...toolParams, path: hostSkillPath }, signal, onUpdate);
			}
			const activeTransport = await connection.requireTransport(signal);
			if (!activeTransport) return localRead.execute(id, toolParams, signal, onUpdate);
			return createReadTool(cwd, { operations: createSbxReadOps(activeTransport, cwd) }).execute(
				id,
				toolParams,
				signal,
				onUpdate,
			);
		},
	});
	pi.registerTool({
		...localWrite,
		label: "write (sbx/host)",
		parameters: withExecutionTarget(localWrite.parameters),
		async execute(id, params, signal, onUpdate) {
			const toolParams = withoutExecutionTarget(params);
			if (params.execution_target === "host") {
				requireApprovedHostExecution(localWrite.name, id, params);
				return localWrite.execute(id, toolParams, signal, onUpdate);
			}
			const activeTransport = await connection.requireTransport(signal);
			if (!activeTransport) return localWrite.execute(id, toolParams, signal, onUpdate);
			return createWriteTool(cwd, { operations: createSbxWriteOps(activeTransport, cwd) }).execute(
				id,
				toolParams,
				signal,
				onUpdate,
			);
		},
	});
	pi.registerTool({
		...localEdit,
		label: "edit (sbx/host)",
		parameters: withExecutionTarget(localEdit.parameters),
		async execute(id, params, signal, onUpdate) {
			const toolParams = withoutExecutionTarget(params);
			if (params.execution_target === "host") {
				requireApprovedHostExecution(localEdit.name, id, params);
				return localEdit.execute(id, toolParams, signal, onUpdate);
			}
			const activeTransport = await connection.requireTransport(signal);
			if (!activeTransport) return localEdit.execute(id, toolParams, signal, onUpdate);
			return createEditTool(cwd, { operations: createSbxEditOps(activeTransport, cwd) }).execute(
				id,
				toolParams,
				signal,
				onUpdate,
			);
		},
	});
	pi.registerTool({
		...localBash,
		label: "bash (sbx/host)",
		parameters: withExecutionTarget(localBash.parameters),
		async execute(id, params, signal, onUpdate) {
			const toolParams = withoutExecutionTarget(params);
			if (params.execution_target === "host") {
				requireApprovedHostExecution(localBash.name, id, params);
				return localBash.execute(id, toolParams, signal, onUpdate);
			}
			const activeTransport = await connection.requireTransport(signal);
			if (!activeTransport) return localBash.execute(id, toolParams, signal, onUpdate);
			return createBashTool(cwd, { operations: createSbxBashOps(activeTransport) }).execute(
				id,
				toolParams,
				signal,
				onUpdate,
			);
		},
	});
	pi.registerTool({
		...localLs,
		label: "ls (sbx/host)",
		parameters: withExecutionTarget(localLs.parameters),
		async execute(id, params, signal, onUpdate) {
			const toolParams = withoutExecutionTarget(params);
			if (params.execution_target === "host") {
				requireApprovedHostExecution(localLs.name, id, params);
				return localLs.execute(id, toolParams, signal, onUpdate);
			}
			const activeTransport = await connection.requireTransport(signal);
			if (!activeTransport) return localLs.execute(id, toolParams, signal, onUpdate);
			return createLsTool(cwd, { operations: createSbxLsOps(activeTransport, cwd) }).execute(
				id,
				toolParams,
				signal,
				onUpdate,
			);
		},
	});
	pi.registerTool({
		...localFind,
		label: "find (sbx/host)",
		parameters: withExecutionTarget(localFind.parameters),
		async execute(id, params, signal, onUpdate) {
			const toolParams = withoutExecutionTarget(params);
			if (params.execution_target === "host") {
				requireApprovedHostExecution(localFind.name, id, params);
				return localFind.execute(id, toolParams, signal, onUpdate);
			}
			const activeTransport = await connection.requireTransport(signal);
			if (!activeTransport) return localFind.execute(id, toolParams, signal, onUpdate);
			return createFindTool(cwd, { operations: createSbxFindOps(activeTransport, cwd) }).execute(
				id,
				toolParams,
				signal,
				onUpdate,
			);
		},
	});
	pi.registerTool({
		...localGrep,
		label: "grep (sbx/host)",
		parameters: withExecutionTarget(localGrep.parameters),
		async execute(id, params, signal, onUpdate) {
			const toolParams = withoutExecutionTarget(params);
			if (params.execution_target === "host") {
				requireApprovedHostExecution(localGrep.name, id, params);
				return localGrep.execute(id, toolParams, signal, onUpdate);
			}
			const activeTransport = await connection.requireTransport(signal);
			if (!activeTransport) return localGrep.execute(id, toolParams, signal, onUpdate);
			return executeSbxGrep(activeTransport, cwd, toolParams, signal);
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		if (connection.state.phase === "host" || !ROUTED_TOOLS.has(event.toolName)) return;
		const input = event.input as Record<string, unknown>;
		if (input.execution_target !== "host") return;
		if (!ctx.hasUI) {
			return { block: true, reason: "Host execution requires user approval, but no interactive UI is available." };
		}
		const generation = sessionGeneration;
		const approved = await ctx.ui.confirm(
			"Allow host execution?",
			hostApprovalMessage(event.toolName, input, cwd),
		);
		if (generation !== sessionGeneration) return { block: true, reason: "Session changed during host approval." };
		if (!approved) return { block: true, reason: "Host execution was denied by the user." };
		approvedHostCalls.set(event.toolCallId, hostRequestFingerprint(event.toolName, input));
	});

	pi.on("tool_execution_end", (event) => {
		approvedHostCalls.delete(event.toolCallId);
	});

	pi.on("user_bash", () => {
		if (connection.state.phase === "host") return undefined;
		// Always claim sandbox-mode commands. Handler errors can fall through to
		// host execution in Pi runtimes; operation failures cannot.
		return { operations: { exec: async (command, cwd, options) => {
			const transport = await connection.requireTransport(options.signal);
			if (!transport) throw new Error("Tool execution environment changed; retry the command.");
			return createSbxBashOps(transport).exec(command, cwd, options);
		} } };
	});

	pi.on("before_agent_start", (event) => {
		discoveredSkills = (event.systemPromptOptions?.skills ?? []).map(({ filePath, baseDir }) => ({
			filePath,
			baseDir,
		}));
		const state = connection.state;
		const sandbox = state.phase === "ready" ? state.sandbox?.name : undefined;
		const sandboxCwd = new WorkspacePaths(state.sandbox?.mounts).toSandbox(cwd);
		const hostTools = pi
			.getActiveTools()
			.filter((name) => !ROUTED_TOOLS.has(name))
			.slice(0, MAX_HOST_TOOL_NAMES);
		const environment = sandbox
			? [
					`Tool execution environment: sbx sandbox ${sandbox}. Pi itself runs on the host; routed tool processes and filesystem operations run in the sandbox.`,
					`Sandbox working directory: ${sandboxCwd}. Shell commands use Linux paths inside the sandbox; command text is not path-translated. Filesystem tools accept relative paths, host workspace paths, or sandbox paths. Host working directory: ${cwd}.`,
					'Routed built-in tools accept execution_target: "sandbox" | "host". Omit execution_target or use "sandbox" normally. Use "host" only when absolutely necessary and sandbox execution cannot perform the operation. Every host-targeted routed tool call requires explicit user approval and interrupts the user, so avoid unnecessary or repeated host requests.',
					SKILL_READ_GUIDANCE,
					hostTools.length > 0
						? `Active extension tools that run on the host by default (up to ${MAX_HOST_TOOL_NAMES}): ${hostTools.join(", ")}.`
						: "No active extension tools run on the host by default.",
				].join("\n")
			: state.phase === "host"
				? "Tool execution environment: host. Sandboxing was explicitly disabled, so Pi tools run directly on the host. execution_target does not require approval in this mode."
				: `Tool execution environment: sandboxing enabled, ${state.phase}. Routed filesystem and shell tools enforce readiness and never fall back to the host. They become available automatically when the sandbox is ready. Do not repeatedly retry unavailable tools. Explicit execution_target: "host" requires user approval even while waiting. The user can choose /sbx off for host execution. ${SKILL_READ_GUIDANCE} ${state.error ?? ""}`;
		const systemPrompt = sandbox ? event.systemPrompt.replace(`Current working directory: ${cwd}`, `Current working directory: ${sandboxCwd}`) : event.systemPrompt;
		return { systemPrompt: `${systemPrompt}\n\n${environment}` };
	});

    const stopRequiredListener = pi.events.on("pi-sbx:require", (data: unknown) => {
        const request=data as {name?:unknown; acknowledge?:unknown};
        if (!request || typeof request.name!=="string" || !request.name.trim() || typeof request.acknowledge!=="function") return;
        if (requiredName!==request.name) {
            requiredName=request.name;
            selectedName=requiredName;
            // Cancel explicit host mode immediately when a launcher attaches a runtime.
            connection.start(requiredName);
        }
        request.acknowledge();
    });

    pi.on("session_shutdown", () => {
        stopRequiredListener();
		sessionGeneration++;
		commandController.abort();
		approvedHostCalls.clear();
		discoveredSkills = [];
		connection.close();
		context = undefined;
	});

	pi.on("session_start", (_event, ctx) => {
		sessionGeneration++;
		commandController.abort();
		commandController = new AbortController();
		approvedHostCalls.clear();
		discoveredSkills = [];
		context = ctx;
		const restored = restoredSelection(ctx);
		selectedName = requiredName ?? restored?.name;
        if (!requiredName && restored?.hostDisabled) connection.host();
        else connection.start(selectedName);
	});

	pi.registerCommand("sbx", {
		description: "Select/retry an sbx sandbox, or use /sbx off to run tools on the host",
		handler: async (args, ctx) => {
			commandController.abort();
			const controller = new AbortController();
			commandController = controller;
			const action = args.trim().toLowerCase();
			if (action === "off" || action === "host") {
				useHostFallback(ctx);
				return;
			}
			if (action && action !== "on") {
				ctx.ui.notify("Usage: /sbx, /sbx on, or /sbx off", "warning");
				return;
			}
			// Commands must remain usable during an agent turn. Connection changes
			// dispose the old worker and reject its calls; never wait for agent idleness.
			if (action === "on") {
				startSandbox(selectedName);
				return;
			}
			let list;
			try {
				list = await connection.list(controller.signal);
                if (requiredName) list={...list,sandboxes:list.sandboxes.filter(sandbox=>sandbox.name===requiredName)};
			} catch {
				if (!controller.signal.aborted) ctx.ui.notify("Could not discover sbx sandboxes. The execution mode was not changed. Run /sbx to retry or /sbx off for host execution.", "warning");
				return;
			}
			if (controller.signal.aborted) return;
			if (list.sandboxes.length === 0) {
				if (connection.state.phase === "host") {
					ctx.ui.notify("No sandbox mounts this workspace. Host execution remains enabled; use /sbx on to wait for a sandbox.", "warning");
				} else startSandbox(selectedName, list);
				return;
			}
			const hostLabel = "Host (disable sandboxing)";
			const labels = [...list.sandboxes.map((sandbox) => {
				const selected = connection.state.phase !== "host" && sandbox.name === selectedName ? " • selected" : "";
				return `${sandbox.name} (${sandbox.status ?? "unknown"})${selected}`;
			}), hostLabel];
			const choice = await ctx.ui.select("Tool execution environment", labels, { signal: controller.signal });
			if (controller.signal.aborted || !choice) return;
			if (choice === hostLabel) {
				useHostFallback(ctx);
				return;
			}
			const sandbox = list.sandboxes[labels.indexOf(choice)];
			if (sandbox) startSandbox(sandbox.name, list);
		},
	});
}
