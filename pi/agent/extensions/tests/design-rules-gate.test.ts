import assert from "node:assert/strict";
import test from "node:test";
import { isMastraUiFile, readsCoreRules } from "../design-rules-gate.ts";

test("matches UI files in Mastra and Platform checkouts and worktrees", () => {
	assert.equal(isMastraUiFile("/home/justin/.rex/worktrees/platform-04fc83a60e68/chore-x/frontend/src/page.tsx"), true);
	assert.equal(isMastraUiFile("/home/justin/.rex/worktrees/mastra/jal/pltfrm-1/packages/playground-ui/src/ds/Button.tsx"), true);
	assert.equal(isMastraUiFile("/Users/justin/dev/mastra/packages/playground-ui/src/a.css"), true);
});

test("ignores non-UI files and other repositories", () => {
	assert.equal(isMastraUiFile("/home/justin/dev/mastra/packages/core/src/a.ts"), false);
	assert.equal(isMastraUiFile("/home/justin/dev/platform/frontend/README.md"), false);
	assert.equal(isMastraUiFile("/home/justin/dev/other/frontend/src/page.tsx"), false);
});

test("recognises a read of the core rules", () => {
	assert.equal(readsCoreRules("/x/node_modules/@mastra/playground-ui/design/rules/core.md"), true);
	assert.equal(readsCoreRules("sed -n 1,40p packages/playground-ui/design/rules/page-frame.md"), false);
});
