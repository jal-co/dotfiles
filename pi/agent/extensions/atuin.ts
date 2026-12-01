/**
 * Atuin extension for pi, as `atuin setup --only --agent-history --agents pi`
 * writes it in Atuin 18.25.1, except that it finds the pinned atuin, records
 * the session's cwd, and reads only pi's own bash result format.
 *
 * Records each bash tool command with author `pi`: command, cwd and exit code
 * only. Output and conversations are never sent to Atuin.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type AgentToolResult,
	type ExtensionAPI,
	type ExtensionContext,
	isToolCallEventType,
} from "@earendil-works/pi-coding-agent";

const ATUIN_AUTHOR = "pi";
// Pi can start outside a login shell without the shell's PATH. The mise shim
// runs the version pinned in ~/.config/mise/config.toml on both machines.
const MISE_ATUIN = join(homedir(), ".local/share/mise/shims/atuin");
const ATUIN = existsSync(MISE_ATUIN) ? MISE_ATUIN : "atuin";
const ATUIN_TIMEOUT_MS = 10_000;

async function startHistory(
	pi: ExtensionAPI,
	cwd: string,
	command: string,
): Promise<string | undefined> {
	try {
		// atuin takes the directory from $PWD, which pi.exec leaves as the directory
		// pi started in, so cwd_filter and directory search would see the wrong one.
		const result = await pi.exec(
			"/usr/bin/env",
			[
				`PWD=${cwd}`,
				ATUIN,
				"history",
				"start",
				"--author",
				ATUIN_AUTHOR,
				"--author-kind",
				"agent",
				"--",
				command,
			],
			{ cwd, timeout: ATUIN_TIMEOUT_MS },
		);

		if (result.code !== 0) return undefined;

		const id = result.stdout.trim();
		return id.length > 0 ? id : undefined;
	} catch {
		return undefined;
	}
}

async function endHistory(
	pi: ExtensionAPI,
	cwd: string,
	historyId: string,
	exitCode: number,
): Promise<void> {
	try {
		await pi.exec(
			ATUIN,
			["history", "end", historyId, "--exit", String(exitCode)],
			{ cwd, timeout: ATUIN_TIMEOUT_MS },
		);
	} catch {
		// Ignore Atuin failures so command execution is never blocked.
	}
}

// pi's bash tool reports failures by appending a status line to the result
// text rather than exposing a numeric exit code, so recover it from there.
function exitCodeFromResult(result: AgentToolResult, isError: boolean): number {
	if (!isError) return 0;

	const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
	const exited = text.match(/Command exited with code (\d+)\s*$/);
	if (exited) return Number(exited[1]);
	if (/Command aborted\]?\s*$/.test(text) || text.startsWith("[Command cancelled]")) return 130;
	if (/Command timed out( after \S+ seconds)?\]?\s*$/.test(text)) return 124;
	return 1;
}

export default function atuinPiExtension(pi: ExtensionAPI) {
	// Atuin history IDs for in-flight bash tool calls, keyed by tool call ID.
	const pending = new Map<string, string>();

	// Observe bash executions through events instead of registering a bash
	// tool: registering one conflicts with other extensions that provide
	// their own bash tool (sandboxes, RTK, remote runners), while events
	// fire no matter which extension's bash tool ends up executing the
	// command.
	pi.on("tool_call", async (event, ctx: ExtensionContext) => {
		if (!isToolCallEventType("bash", event)) return;

		const { command } = event.input;
		if (command.length === 0) return;

		const historyId = await startHistory(pi, ctx.cwd, command);
		if (historyId) pending.set(event.toolCallId, historyId);
	});

	// tool_execution_end also fires when another extension blocks the call,
	// unlike tool_result, so entries started above are always closed.
	pi.on("tool_execution_end", async (event, ctx: ExtensionContext) => {
		const historyId = pending.get(event.toolCallId);
		if (!historyId) return;
		pending.delete(event.toolCallId);

		// Not awaited: when a sync is due, `history end` runs it before exiting, and
		// the agent should not wait on the network. endHistory never rejects.
		void endHistory(pi, ctx.cwd, historyId, exitCodeFromResult(event.result, event.isError));
	});
}
