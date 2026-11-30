---
name: mine-ui-corrections
description: Mine Justin's own UI corrections from Pi session traces on Mastra work, cluster them by the design decision they show, and propose hardening for the owning rule, shared component default, or lint or test that enforces it. Use when Justin says a UI is wrong, asks what keeps getting corrected, wants the design system to need fewer skills, or asks to learn from past sessions. Triggers on: corrections, what do I keep correcting, learn from my sessions, harden the rules, make the DS enforce this, traces, past UI feedback.
---

# Mine UI corrections

Find the decisions Justin keeps correcting, then move each one into the place that enforces it. Prefer the design system (shared component defaults, lint rules, drift tests) over prose in skills. A rule that only lives in a skill is weaker than one the code enforces.

This skill finds evidence. Applying a change follows `learn-ui` in `mastra-design`, which ends in an approved proposal, and `/learn` stays the entry point for PR-based evidence.

## 1. Choose the traces

Scope to Mastra work: session directories under `~/.pi/agent/sessions/` whose names contain `mastra-` or `platform-`, plus the Rex worktree directories for `mastra` and `platform`. Honor any narrower scope Justin gives. Do not scan the whole archive.

Use bounded reads. A session file can be over 60 MB. Parse line by line with a streaming reader, never load a whole file, and never print full transcripts.

## 2. Keep only Justin's own words

Keep a message only when all of these hold:

- its role is user, and it is typed text, not a tool result
- it is not an injected context block (`<file name=`), a coordinator handoff, a task brief, or a system notice
- it is about a UI decision: spacing, alignment, layout, a control, an icon, copy, a state, motion, or a component choice

Record the file, the line number, the session name, and the message. Drop anything that fails a check, and say how many you dropped. Do not guess at intent from a neighbouring agent message.

## 3. Cluster by decision

Group the kept messages by the decision they show, not by the words used. Two messages that correct the same convention form one cluster, even when they name different pages.

For each cluster record:

- the decision, in one plain sentence
- the examples, with session and line
- the surfaces involved
- whether the correction recurs across sessions or pages

A cluster with one example is an observation. It is not a rule.

## 4. Decide where it belongs

For each cluster, check the current owner before proposing anything:

1. Shared implementation: does a playground-ui component already get this wrong by default? If so, the fix belongs there, and the default changes once for every caller.
2. Enforcement: can a lint rule, a RuleTester case, or a drift test catch the mistake? Prefer this when the mistake is mechanical, such as a raw control or a misplaced action.
3. Guidance: only when the decision is judgement that code cannot check. Put it in the owning rule file, using `learn-ui` step 3.

A call-site override is a symptom. Look for the shared owner before editing guidance.

## 5. Report and stop

Output, per cluster: decision, evidence count, owner (shared component, lint, test, or guidance), the proposed change, and the risk. Rank by how often the correction recurs. Then stop.

Do not edit code, rules, or skills. Do not commit, push, or open a PR. Ask Justin one question: which cluster to turn into a proposal.

## Rules

- Evidence is what Justin typed. An agent's paraphrase is not evidence.
- An approval or agreement is not a rule. Only repeated corrections, or one costly failure, qualify.
- Keep Mastra's private work private. Report the surface names, and quote only what the cluster needs.
- If the traces contain no usable corrections, say so and stop.
