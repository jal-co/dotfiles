import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";

const UI_FILE = /\.(?:tsx|jsx|css)$/;
const MASTRA_UI_DIR = /\/(?:mastra|platform)(?:-[0-9a-f]{12})?\/(?:.*\/)?(?:packages\/playground-ui|frontend)\//;
const CORE_RULES = /design\/rules\/core\.md/;

export const isMastraUiFile = (path: string) => UI_FILE.test(path) && MASTRA_UI_DIR.test(path);
export const readsCoreRules = (text: string) => CORE_RULES.test(text);

export const GATE_REASON =
	"Read design/rules/core.md first (in the playground-ui package or `frontend/node_modules/@mastra/playground-ui/`), then open the closest existing page in the same product area and match its shell, layout, header, toolbar and control sizes before editing UI. If this checkout has no design/ folder, tell Justin instead of editing.";

export default function designRulesGate(pi: ExtensionAPI): void {
	let rulesRead = false;

	pi.on("session_start", () => {
		rulesRead = false;
	});
	pi.on("tool_call", (event) => {
		if (isToolCallEventType("read", event)) {
			if (readsCoreRules(event.input.path)) rulesRead = true;
			return undefined;
		}
		if (isToolCallEventType("bash", event)) {
			if (readsCoreRules(event.input.command)) rulesRead = true;
			return undefined;
		}
		if (rulesRead) return undefined;
		if (isToolCallEventType("edit", event) || isToolCallEventType("write", event)) {
			if (isMastraUiFile(event.input.path)) return { block: true, reason: GATE_REASON };
		}
		return undefined;
	});
}
