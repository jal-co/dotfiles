---
name: skills-audit
description: Audit local skills for duplicate or dead skills, vague rules, missing why, and one-source-of-truth violations. Report only; no edits.
disable-model-invocation: true
---

<instructions>

1. List every skill under `~/.agents/skills` (including `work/` and linked private skills) and resolve each link with `realpath`. A skill reachable from two real paths is a duplicate source: report both paths.
2. Read `emil-writing-skills` and the `writing-for-agents` guidance once, then hold every skill to them.
3. For each skill, read `SKILL.md` and its referenced files, then check:
   - **Triggers:** the description names distinct branches only; synonyms for one branch are collapsed.
   - **Rules:** each carries its why, uses "always" or "never" or a number instead of hedge words, and restates nothing the model or the environment already supplies.
   - **Source of truth:** a meaning appears once. Copied rule text, or a path to a copy that can drift, is a finding.
   - **Dead weight:** references to tools, repos or paths that no longer exist (check each with `ls`), or skills Justin said he stopped using.
4. Try to disprove each finding against the skill's full text before keeping it. Drop findings with no behavioral or maintenance consequence.
5. Stop after the report. Do not edit or delete any skill.

</instructions>

<format>
Findings ranked high, medium, low. Each: location with line, the evidence quoted briefly, the consequence, and the smallest fix. Close with an "examined and fine" line for intentional differences. Say "no material findings" when there are none.
</format>
