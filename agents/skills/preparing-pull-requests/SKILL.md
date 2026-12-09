---
name: preparing-pull-requests
disable-model-invocation: true
description: Use when preparing, opening, updating, or finalizing a pull request; when asked to create a PR, draft a PR description, push a change for review, attach PR screenshots, or make a branch ready for review. Also use before implementing UI changes intended for a PR so before screenshots are captured in time.
---

# Preparing pull requests

<workflow>

1. Read repository instructions, `CONTRIBUTING.md`, the PR template, and the complete diff against the actual base. Load `git` for Git operations and repository-specific exceptions. Load `gh-stack` only for an existing or explicitly requested stack. Confirm which changes belong to this PR; preserve unrelated work.
2. For a change to existing rendered UI, the before capture is the first step, before the first edit to any UI file. Follow "Baseline first" in `~/.agents/skills/pr-screenshots/SKILL.md`: capture every surface and state the change will touch in light and dark at 1440px into the `shots.mjs dir` folder and record it with `shots.mjs record before`. Capturing first costs one command; capturing later costs a second checkout, and is how 15 of 80 recent UI PRs shipped without a before pair. If the edit already happened, recover from a read-only base checkout as that section describes. Never stash, switch branches, check base files out into the task checkout, or relabel an after shot as before. New UI needs after evidence only. After implementation, run the required Agent Browser journey and applicable Playwright assertions, obtain required human localhost approval, then capture the verified after state, including the resulting interaction state, with the same route, state, and crop as the before.
3. Before drafting the title or body, load `write-like-justin` and `emil-unslop-writing`. Use the body contract below. For a change whose control flow, data flow, state transitions, or ownership need explanation, include one small `diff`-fenced sketch. Prefix added and removed lines with `+` and `-` in the first column; keep unchanged context unmarked. Simple changes need no sketch.
4. Load `ponytail-review` and review the complete diff for avoidable complexity. Apply valid findings, then run applicable existing checks and the repository's anti-slop pass. For a UI PR, run `node ~/.agents/skills/pr-screenshots/scripts/shots.mjs check` and carry each note it prints into the body, build the screenshot block with `format.mjs --grid`, which also writes the ghost and flip for every changed pair, then run `node ~/.agents/skills/pr-screenshots/scripts/format.mjs --check <body-file>`. Stop on unresolved findings, failing checks, a failing `shots.mjs check` or `--check`, or missing required human approval. Publish only when the user authorized it. Use GitHub CLI 2.99.0 or later with repeatable `gh --attach` flags and matching local image references in the body. Upload-only assets stay out of Git. Preserve existing issue links and link the PR to the supplied issue.
5. Read back the published PR. Verify the title, body, issue linkage, rendered diff, and every attachment at its final URL. For a UI PR, save the published body and run `format.mjs --check <file> --published`; it fails while any local `./` path remains. A successful upload command alone is insufficient. Report the PR URL and any remaining blocker accurately. Do not request reviewers, merge, or create issues without the required authorization.

</workflow>

<format>

The body contains, in order:

1. One or two sentences stating what changed and why.
2. One `diff`-fenced sketch when the change needs it.
3. The `pr-screenshots` block for UI changes: Before, After, What moved, and Old ⇄ New columns for existing UI, one row per theme; a Preview row for new UI. Specific alt text on every image.
4. One line naming the checks actually run and their results.

Keep prose under 120 words, excluding code fences and the screenshot table. Honor required repository-template fields. Use plain sentences, present tense, and Justin's voice. Omit implementation narration, redundant headings, checklists, em dashes, filler, and AI attribution. Never claim an unrun test passed.

</format>

<example>

```markdown
Keeps the selected project after refresh instead of resetting to the first project.

Verified: project-selection tests pass; selected a project and refreshed in the browser.
```

</example>
