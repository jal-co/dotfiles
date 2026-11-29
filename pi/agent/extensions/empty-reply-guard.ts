import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Part = { type: string; text?: string };
type Reply = { role: string; stopReason?: string; content: Part[] };

const NUDGE = "Your last turn ended without any text for Justin. Reply now: what happened, the evidence, and the one thing he must do.";

export function lacksReply(messages: readonly Reply[]): boolean {
	const last = messages.filter((m) => m.role === "assistant").at(-1);
	if (!last || last.stopReason === "aborted" || last.stopReason === "error") return false;
	return last.content.filter((p) => p.type === "text").every((p) => (p.text ?? "").trim() === "");
}

export default function emptyReplyGuard(pi: ExtensionAPI): void {
	let empty = false;
	let nudged = false;

	pi.on("agent_start", () => {
		nudged = false;
	});
	pi.on("agent_end", (event) => {
		empty = lacksReply(event.messages.flatMap((m) => ("content" in m && Array.isArray(m.content) ? [{ role: m.role, stopReason: "stopReason" in m ? m.stopReason : undefined, content: m.content }] : [])));
	});
	pi.on("agent_before_settle", (event) => {
		if (!empty || nudged || event.outcome !== "completed") return;
		nudged = true;
		return {
			entries: [...event.entries, { type: "custom_message", customType: "empty-reply-guard", content: NUDGE, display: false }],
			continue: true,
		};
	});
}
