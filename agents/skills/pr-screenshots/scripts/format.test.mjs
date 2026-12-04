import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { encodePng } from "./ghost-diff.mjs";
import { addMoved, attachList, buildPairs, checkBody, formatMarkdown } from "./format.mjs";

function page(blockTop) {
	const width = 200, height = 120;
	const rgb = new Uint8ClampedArray(width * height * 3).fill(255);
	for (let y = blockTop; y < blockTop + 10; y++) for (let x = 20; x < 80; x++) rgb.set([0, 0, 0], (y * width + x) * 3);
	return encodePng({ width, height, rgb });
}

function shots() {
	const cwd = mkdtempSync(join(tmpdir(), "format-test-"));
	writeFileSync(join(cwd, "before-light.png"), page(20));
	writeFileSync(join(cwd, "after-light.png"), page(40));
	writeFileSync(join(cwd, "before-dark.png"), page(20));
	writeFileSync(join(cwd, "after-dark.png"), page(20));
	const pairs = buildPairs({
		before: ["before-light.png", "before-dark.png"],
		after: ["after-light.png", "after-dark.png"],
		labels: ["Light", "Dark"],
		beforeAlts: ["Menu clipped, light", "Menu clipped, dark"],
		afterAlts: ["Menu fixed, light", "Menu fixed, dark"],
	});
	return { cwd, pairs: addMoved(pairs, cwd) };
}

test("a changed pair gets a ghost and flip, an identical pair says so, and both pass the check", () => {
	const { cwd, pairs } = shots();
	assert.deepEqual(pairs[0].moved, { ghost: "after-light-ghost.png", flip: "after-light-flip.gif" });
	assert.equal(pairs[1].moved, null);
	const block = formatMarkdown(pairs, { cwd, grid: true });
	assert.match(block, /\| Light \|.*after-light-ghost\.png\) \|.*after-light-flip\.gif\) \|/);
	assert.match(block, /\| Dark \|.*\| No visible change \|\s+\|/);
	assert.deepEqual(checkBody(block), []);
	assert.ok(attachList(pairs, { cwd }).includes("./after-light-flip.gif"));
	assert.match(checkBody(block, { published: true }).join(), /local \.\/ paths/);
});

test("the check stops a UI body without before and after, ghost columns, both themes or specific alt text", () => {
	assert.match(checkBody("Fixes the menu.").join(), /No before-and-after screenshots/);
	const old = "<!-- before-and-after:start -->\n| | Before | After |\n| --- | --- | --- |\n| Light | ![Before Light](./b.png) | ![After Light](./a.png) |\n<!-- before-and-after:end -->";
	const problems = checkBody(old).join("\n");
	assert.match(problems, /What moved/);
	assert.match(problems, /No Dark capture/);
	assert.match(problems, /Generic alt text/);
	assert.doesNotMatch(checkBody(old, { singleTheme: true }).join(), /No Dark capture/);
	const missing = "<!-- before-and-after:start -->\n| | Before | After | What moved | Old ⇄ New |\n| --- | --- | --- | --- | --- |\n| Light | ![x](./b.png) | ![y](./a.png) | | |\n| Dark | ![x](./b2.png) | ![y](./a2.png) | No visible change | |\n<!-- before-and-after:end -->";
	assert.deepEqual(checkBody(missing), ["Light: a changed pair is missing its ghost and flip, or \"No visible change\"."]);
});

test("new UI passes with Preview rows only", () => {
	const block = "<!-- before-and-after:start -->\n| | Light | Dark |\n| --- | --- | --- |\n| Preview | ![New panel, light](./l.png) | ![New panel, dark](./d.png) |\n<!-- before-and-after:end -->";
	assert.deepEqual(checkBody(block), []);
});
