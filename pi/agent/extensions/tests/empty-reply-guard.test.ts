import assert from "node:assert/strict";
import test from "node:test";
import { lacksReply } from "../empty-reply-guard.ts";

type Part = { type: string; text?: string };
const assistant = (content: Part[], stopReason = "stop") => ({ role: "assistant", stopReason, content });

test("flags a final assistant message with no text", () => {
	assert.equal(lacksReply([assistant([{ type: "toolCall" }])]), true);
	assert.equal(lacksReply([assistant([{ type: "text", text: "  " }])]), true);
});

test("accepts text and ignores aborted or errored runs", () => {
	assert.equal(lacksReply([assistant([{ type: "text", text: "done" }])]), false);
	assert.equal(lacksReply([assistant([], "aborted")]), false);
	assert.equal(lacksReply([assistant([], "error")]), false);
	assert.equal(lacksReply([]), false);
});
