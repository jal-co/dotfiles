import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Part = { type?: string; text?: string };
type Message = { role?: string; stopReason?: string; content?: string | Part[] };

const NUDGE = "Your last turn ended without any text for Justin. Reply now: what happened, the evidence, and the one thing he must do.";

export function lacksReply(messages: Message[]): boolean {
	const last = messages.filter((m) => m.role === "assistant").at(-1);
	if (!last || last.stopReason === "aborted" || last.stopReason === "error") return false;
	const text = typeof last.content === "string" ? last.content : (last.content ?? []).filter((p) => p.type === "text").map((p) => p.text ?? "").join("");
	return text.trim() === "";
}

export default function emptyReplyGuard(pi: ExtensionAPI): void {
	let empty = false;
	let nudged = false;

	pi.on("agent_start", () => {
		nudged = false;
	});
	pi.on("agent_end", (event) => {
		empty = lacksReply(event.messages as Message[]);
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
