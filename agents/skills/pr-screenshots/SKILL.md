---
name: pr-screenshots
disable-model-invocation: true
description: Use when attaching screenshots, images, or videos to GitHub or Azure DevOps issues, pull requests, and comments, especially for before-and-after UI evidence.
---

# PR Screenshots

<overview>
Attach visual evidence directly to the issue, pull request, or comment so reviewers can inspect the result without checking out the branch. GitHub uploads use the native `gh --attach` workflow.
</overview>

<workflow>

1. Capture the before state of existing UI before the first edit to any rendered UI, in light and dark, for every surface and state the change will touch, then record it with `shots.mjs` (see [Baseline first](#baseline-first)). This step is required, not a fallback: a before shot taken later needs a second checkout and a second server.
2. Capture the verified after state in the same themes, viewport, crop, content state, and scroll position, and record it with `shots.mjs record after` and the same `--route`, `--state`, and `--data`.
3. Validate every before-and-after pair with `agent-browser diff screenshot --baseline <before.png>` before upload.
4. Build the block with `scripts/format.mjs --grid`. It writes the ghost and flip for every changed pair and adds their columns, so they are never a separate manual step. Keep images visible instead of placing them in a collapsed section.
5. Run `shots.mjs check`, then `scripts/format.mjs --check <body-file>`. Do not publish a UI PR body that fails either. Put every note `shots.mjs check` prints, such as a waiver or a reconstructed before, in the PR body.
6. Upload with the platform workflow below.
7. Open the published issue, pull request, or comment and verify every image or video renders for reviewers. Run `--check <file> --published` on the published body.

## Baseline first

`shots.mjs` keeps a task's shots in one folder inside the checkout's Git directory, so they are never committed, survive new sessions, and are found again by the after capture and the PR. It records each shot's route, state, data, theme, viewport, size, and commit, and refuses a before shot from a checkout that has commits or uncommitted changes, because that checkout no longer shows the before state.

```bash
SHOTS=~/.agents/skills/pr-screenshots/scripts/shots.mjs
D="$(node $SHOTS dir)"
mdev shot platform --path /agents --out "$D/agents-before"     # outside Mastra: the Agent Browser loop below, saving into $D
node $SHOTS record before "$D"/agents-before-*.png --route /agents --state "list with three agents" --data "seeded test org"
# implement, verify, then the same route, state and data:
mdev shot platform --path /agents --out "$D/agents-after"
node $SHOTS record after "$D"/agents-after-*.png --route /agents --state "list with three agents" --data "seeded test org"
node $SHOTS check
```

New UI that has no before state takes `record after --new`. A task with no rendered UI skips this skill.

If the before state cannot be reached before the edit (sign-in, missing data, a service down), MUST stop before editing and ask Justin with `ask_user_question`, naming the concrete blocker. Only his explicit answer waives the before shot; record it with `node $SHOTS waive --reason "<his words>"`. MUST NOT substitute a blank page, another route, or the after state, because a reviewer reads any image in the Before column as the base.

### Recover a missed baseline

When the edit already happened, capture the base from a separate checkout. The task's own authorization covers this; it needs no new permission round and no new agent:

```bash
REF="$(node $SHOTS reference)"    # detached checkout at the merge base, beside the task checkout; reused if it exists
mdev shot platform --path /agents --out "$D/agents" --base "$REF"    # writes agents-before-*.png and agents-after-*.png
node $SHOTS record before "$D"/agents-before-*.png --from "$REF" --route /agents --state "list with three agents" --data "seeded test org"
```

Outside Mastra, start the app from `$REF` on its own port and capture it with the Agent Browser loop. MUST NOT stash, switch, reset, or `git checkout <base> -- <files>` in the task checkout, because that risks the implementation and the before shot would show a hybrid. MUST NOT edit or commit in `$REF`. Stop any server you start there (`mdev down` inside it). Nothing removes `$REF` automatically and Rex cleanup does not know it, so name its path in the final report. Ask Justin only when access fails or the checkout's ownership is unclear.

## Capture settings

Capture at 1440x1000 CSS pixels and device pixel ratio 2, the task-browser default. Never capture mobile or 320px widths for PR evidence. Use only the task browser, `mdev shot`, or Agent Browser with an isolated session, never a personal browser profile or its cookies, and keep tokens, keys, and personal data out of every frame.

## Mastra: `mdev shot`

In a Mastra worktree, one command captures light and dark for a route in one browser session, signed in as the Platform test user, as shown in [Baseline first](#baseline-first). For Storybook, pass the canvas URL as the path, such as `--path '/iframe.html?id=layout-sidebar--default&viewMode=story'`; `mdev shot` sets the `globals=theme:` parameter per theme. `--base <checkout>` shoots both checkouts at the same time and writes `<out>-before-<theme>.png` beside `<out>-after-<theme>.png`.

## Agent Browser capture

When Agent Browser drives the capture, produce both themes in one browser session and scope the crop to the changed surface instead of cropping images afterward. A Storybook canvas ignores `set media`; open the canvas URL with `&globals=theme:light`, then `&globals=theme:dark`, in the same session instead. Otherwise both files come out in the same theme.

```bash
agent-browser set media light
agent-browser screenshot "$D/before-light.png"
agent-browser set media dark
agent-browser screenshot "$D/before-dark.png"
```

After implementation, recapture the same routes and states, then validate each pair:

```bash
agent-browser set media dark
agent-browser diff screenshot --baseline "$D/before-dark.png" --output ./pair-check-dark.png
```

A dimension-mismatch result means the viewport, device pixel ratio, or crop drifted; recapture rather than resizing an image. Inspect the reported mismatch regions: changes outside the edited surface are unintended regressions to fix or report, not evidence to upload. The generated red-highlight diff image is a validation artifact only. Never attach it; reviewers can't tell old positions from new ones in it. Show what moved with the ghost and flip below. Use `--selector <sel>` on `screenshot` capture and `diff screenshot` for element-scoped pairs, including Storybook's `#storybook-root`.

### Show what moved: ghost and flip

Every changed pair needs a ghost and a flip. `format.mjs` makes them for every pair with a `--before` PNG, writing `<after>-ghost.png` and `<after>-flip.gif` beside the after file, and skips byte-identical pairs without decoding them. To inspect one pair on its own, run `scripts/ghost-diff.mjs`:

```bash
node ~/.agents/skills/pr-screenshots/scripts/ghost-diff.mjs ./before-light.png ./after-light.png --out ./settings-light
```

Either way, two files come out, both cropped to the area that changed:

- `<prefix>-ghost.png`: one image with the new layout in blue and the old one in faint red, with a small New and Old legend in the corner. Dark pages are drawn light so the colours stay readable.
- `<prefix>-flip.gif`: Before and after flipping every 0.9 seconds, each frame tagged Old or New. GitHub plays it inline.

An identical pair gets no files, and `format.mjs` writes "No visible change" in its What moved cell. Pairs of different sizes are refused, so recapture instead of resizing.

### Full-page captures

Scope the crop to the changed surface whenever possible. When the whole page must be shown, GitHub centers a shorter image vertically inside its table cell, so the tops of a before and after pair misalign. Make both files the same pixel height:

1. Open both states at the same viewport and read `document.documentElement.scrollHeight` in each.
2. In the shorter page only, append bottom-only space up to the taller height, then take both `--full` screenshots:

```bash
agent-browser eval "const d=document.createElement('div');d.style.height=(TALLER-document.documentElement.scrollHeight)+'px';document.body.append(d)"
agent-browser screenshot --full ./after-light.png
```

3. Confirm both files have identical pixel dimensions before upload.

Never add space above the page, because that shifts content and breaks the pair. Padding is an alignment aid, not a way to hide a layout change; the `diff screenshot` check still applies to the unpadded region.

A motion, transition, drag-and-drop, multi-step interaction, loading animation, or timing-sensitive feedback change MUST include a short video with matching theme and viewport state:

```bash
agent-browser record start ./interaction.webm
# perform one focused interaction
agent-browser record stop
ffmpeg -y -i ./interaction.webm -an -c:v libx264 -preset slow -crf 18 -pix_fmt yuv420p -movflags +faststart ./interaction.mp4
```

Start from a settled initial state and stop after the final state settles. Keep the interaction focused enough to review without scrubbing. Upload the MP4 for consistent playback. A recording supplements the required resulting-state screenshot; it never replaces it.

</workflow>

<format>

```markdown
| | Before | After | What moved | Old ⇄ New |
| --- | --- | --- | --- | --- |
| Light | ![Navigation clipped in light mode](./before-light.png) | ![Navigation fixed in light mode](./after-light.png) | ![What moved: Navigation fixed in light mode](./after-light-ghost.png) | ![Old and new: Navigation fixed in light mode](./after-light-flip.gif) |
| Dark | ![Navigation clipped in dark mode](./before-dark.png) | ![Navigation fixed in dark mode](./after-dark.png) | No visible change | |
```

Before and After MUST be the columns, with one row per theme, so each pair sits side by side and a reviewer compares it left to right. They MUST NOT be stacked as rows. `format.mjs --grid` writes this table; don't build it by hand.

Before-and-after pairs MUST use the same CSS viewport dimensions, device pixel ratio, browser zoom, `visualViewport.scale`, crop, content state, scroll position, and capture method. Browser zoom and `visualViewport.scale` MUST remain `1`. Matching output image dimensions alone is insufficient because a Retina screenshot can have twice as many pixels as its CSS viewport.

Agents MUST verify each pair's browser metrics before capture and its pixel dimensions before upload. They MUST NOT pass a Retina image's physical pixel dimensions to `set viewport`; browser viewport commands use CSS pixels. Capture and record at device pixel ratio 2 (`set viewport <w> <h> 2`, the task-browser default) so media stays sharp on Retina screens; never downscale a 2x image or video before upload. A mismatch requires recapture, not resizing one image afterward.

UI screenshot sets SHOULD show light and dark variants whenever the surface supports both. UI changes MUST include both themes; if the surface supports only one theme, state that in the pull request. Use HTML only when display sizing is needed:

```html
<img src="uploaded-url" width="600" alt="Navigation with the selected item fully visible" />
```

</format>

<instructions>

## Playground UI Storybook

For `packages/playground-ui`, use Storybook's native **Open canvas in new tab** action for the exact story. This opens the isolated `iframe.html?id={story-id}&viewMode=story` canvas.

PR screenshots MUST contain only the rendered story canvas. They MUST NOT include the Storybook sidebar, toolbar, addon panels, browser address bar, or other Storybook manager chrome. Do not take a full Storybook screenshot and crop the manager UI away afterward.

Set the Storybook background global to Light, open the canvas, and save the light screenshot. Repeat with Dark. Confirm the preview document has the expected `light` or `dark` class before capture.

When capture is automated, use the repository's installed Playwright and save an element screenshot of `#storybook-root` from the canvas-only URL:

```ts
await page.locator('#storybook-root').screenshot({ path: screenshotPath });
```

Use the story's stable rendered state. For an interaction change, complete the interaction in the canvas and capture the resulting state.

## GitHub

GitHub CLI 2.99.0 or later is REQUIRED. Confirm with `gh --version` when the installed version is uncertain.

Use repeatable `--attach` flags with `gh issue create`, `gh issue edit`, `gh issue comment`, `gh pr create`, `gh pr edit`, or `gh pr comment`:

```bash
gh pr edit 123 \
  --body-file /tmp/pr-body.md \
  --attach ./before.png \
  --attach ./after.png
```

Reference each local path in the Markdown body and pass the same path through `--attach`. GitHub CLI rewrites the local reference in place and preserves its alt text. An attached file that is absent from the body is appended at the end.

For an appended image, add alt text after `#` and quote the argument:

```bash
gh issue comment 456 --attach './error.png#Settings form showing a validation error'
```

Images support PNG, JPEG, GIF, WebP, and SVG. Videos support MP4, MOV, and WebM. Video references MUST be the only content in their paragraph to render as a player. Alt text after `#` does not apply to video.

The authenticated GitHub account MUST have write access to upload media. GitHub Enterprise Server does not support this workflow. Images and GIFs have a 10 MB limit. Videos have a 10 MB limit on Free plans and a 100 MB limit on paid plans.

### Format and replace one marked block

`scripts/format.mjs` (vendored from vercel-labs/before-and-after, PolyForm Shield, license beside it; we added `--grid` and the alt flags) formats existing local media and replaces one `<!-- before-and-after:start/end -->` block in the PR body, so redone screenshots never duplicate evidence. It errors on a missing file, whitespace in a path, a path outside the working directory, mismatched pair counts, an incomplete or repeated marker, and a before image paired with an after video.

Run it from the directory that holds the media, `cd "$D"`. `--grid` with a `--label` per theme emits the grid from the format section, one row per theme, and writes the ghost and flip for each changed pair; `--attach-list` lists them with the screenshots. `--before-alt` and `--after-alt` set specific alt text. Alt flags are matched to pairs by position, so pass one for every pair or none:

```bash
SCRIPT=~/.agents/skills/pr-screenshots/scripts/format.mjs
gh pr view 123 --json body --jq .body > body.md
node $SCRIPT --grid --body-file body.md \
  --before before-light.png --after after-light.png --label Light \
  --before-alt "Navigation clipped in light mode" --after-alt "Navigation fixed in light mode" \
  --before before-dark.png --after after-dark.png --label Dark \
  --before-alt "Navigation clipped in dark mode" --after-alt "Navigation fixed in dark mode" > next.md
node $SCRIPT --check next.md   # stop here if it fails
ARGS=(); while IFS= read -r f; do ARGS+=(--attach "$f"); done < <(node $SCRIPT --attach-list \
  --before before-light.png --after after-light.png --before before-dark.png --after after-dark.png)
gh pr edit 123 --body-file next.md "${ARGS[@]}"
```

For new UI, drop the `--before` flags and the grid gets a single Preview row with one column per theme. Without `--grid` each label becomes its own Before/After table, which suits one-theme surfaces. Without alt flags the alt text falls back to generic text such as `Before Light`; always pass specific alt text. With no existing block the script appends one; move it after the opening sentence or sketch and before implementation detail, never into the middle of other Markdown. Read the published body back and run `node $SCRIPT --check published.md --published`; it fails while a local `./` path remains. `--check` also stops a body with no screenshots, existing UI without a Before column, a changed pair without its ghost and flip, a missing Light or Dark row (pass `--single-theme` only when the surface has one theme, and say so in the PR), and generic alt text. It reads the marked block, or the whole body when a hand-built table has no markers.

### Before and after videos side by side

`gh --attach` does not rewrite local paths inside `<video src>`, so a side-by-side table takes two steps:

1. Upload both videos as own-line references in a temporary PR comment: `gh pr comment 123 --body-file videos.md --attach ./before.mp4 --attach ./after.mp4`.
2. Read the comment with `gh api` and collect the `https://github.com/user-attachments/assets/...` URLs in before, after order.
3. Build the table and edit the PR body: `node $SCRIPT --body-file body.md --before-video-url URL --after-video-url URL > next.md`, then `gh pr edit 123 --body-file next.md`.
4. Read the edited body back and confirm both URLs are present, then delete the temporary comment. Deleting first loses the only copy of the upload if the edit failed.
5. Open the rendered PR and confirm both players load and show controls.

A single after-only video needs no table: use an own-line reference with `--attach`.

Agents MUST use `gh --attach` for supported GitHub media uploads. They MUST NOT commit upload assets to an orphan branch or use browser-cookie upload endpoints as a workaround.

## Azure DevOps

Upload PR images through the attachment REST API with `POST` to:

```text
https://{org}.visualstudio.com/{projectId}/_apis/git/repositories/{repoId}/pullRequests/{prId}/attachments/{filename}?api-version=7.1-preview.1
```

Use `HttpClient` for binary uploads. Use a new filename when replacing an attachment. Reference the full attachment URL in Markdown, and do not commit screenshots to the branch.

</instructions>

<quality-checklist>

- Existing UI has matched before-and-after evidence in light and dark themes when supported, and `shots.mjs check` passes.
- A before shot recovered from a base checkout, or waived by Justin, is labelled that way in the PR.
- Each comparison pair has identical CSS viewport, device pixel ratio, zoom, visual scale, crop, output dimensions, and capture method.
- Playground UI captures contain only `#storybook-root`, with no Storybook or browser chrome.
- Every image has specific alt text.
- Every changed pair has its ghost and flip, every identical pair says "No visible change", and no red-highlight diff image is attached.
- `format.mjs --check` passes on the body before publishing, and `--check --published` passes on the published body.
- Uploaded media comes from the locally verified state.
- Motion and timing changes include a focused MP4 plus a resulting-state screenshot.
- The published body keeps images visible.
- Every attachment renders at the published URL.

</quality-checklist>
