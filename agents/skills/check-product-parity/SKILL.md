---
name: check-product-parity
description: Check that a Mastra product area matches its sibling surfaces in the same product, such as Browsers against Sandboxes and File systems inside Platform, or a new Project page against other Project pages. Read-only audit that compares layout, actions, motion, status, empty and error states, and copy, then reports each mismatch with a fix or an intended reason. Use when building or reviewing a page, list, detail view or flow, or when a surface feels different from its neighbours. Triggers on: parity, match the other pages, consistent with, inconsistent, drift, same as Sandboxes, same as File systems, feels different.
---

# Check product parity

Compare one product area with its siblings in the same product. Report differences only. Do not edit code.

## 1. Pick the area and its siblings

Name the surface you are checking and the sibling surfaces it should match. Use the same product first: Browsers with Sandboxes and File systems, not with the marketing site. If no sibling exists, say so and stop.

Read each surface's route and components in the repo before judging it. Use the file paths, not memory.

## 2. Compare these dimensions

For each sibling pair, check:

- **Layout:** header, toolbar, list or table, and detail page structure. Same regions in the same order.
- **Actions:** same verb for the same job, same placement, same icon-and-label rule, same confirm pattern for destructive actions.
- **Motion:** same enter and exit timing, same hover and press behavior, same loading transition.
- **Status:** runtime state uses Status everywhere, with the same labels and colors for the same state.
- **Empty and error:** same structure for first-use empty, filtered empty and error, with retry in place.
- **Notices:** shown only when they add information the page does not already show.
- **Copy:** sentence case, no middle-dot separators, no em dashes, same terms for the same object.
- **Keyboard and focus:** same tab order and focus treatment.

## 3. Report

Output one table, one row per mismatch:

| Dimension | Area | Sibling | What differs | Verdict |
| --- | --- | --- | --- | --- |

Verdict is one of:
- **Bug:** should match the sibling. Give the file and line.
- **Intended:** the difference is deliberate. Give the reason in one line, and say where it is recorded.
- **Unknown:** you could not verify it from code. Say what would settle it, such as a screenshot or a test.

End with a count per verdict. Do not list matching dimensions.

## Rules

- Read-only. Do not change files, tokens or components.
- Prefer code evidence over screenshots. Mark anything you could only see visually as Unknown.
- A difference that the sibling also has in a different place is not a match. Say so.
- Do not propose a new pattern. The sibling is the reference.
- If Justin has not approved a design direction, say so in the report and do not declare an intended difference.
