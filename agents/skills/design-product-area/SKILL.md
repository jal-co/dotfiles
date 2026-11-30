---
name: design-product-area
description: Design a product area in Mastra, such as Browsers in Platform, before building it. Enumerates every surface and state, checks parity with the closest existing surfaces (Projects, File systems, Sandboxes), and gets a state board approved before any build. Use when starting or reshaping a page, list, detail view or flow in Platform or Studio, or when a new surface feels inconsistent with its neighbours. Triggers on: design a page, every state, state board, parity, match File systems, match Sandboxes, polish, new surface, new flow.
---

# Design a product area

Build from a fixed list of states and a fixed list of reference surfaces. Designing one happy path at a time loses empty, error and loading states late, and drifts actions and motion away from sibling surfaces.

## 1. Scope the area

List every route and component the change touches, grouped by level: org, project, detail, and create or edit flows. Name the closest existing area for each (for example Browsers list uses File systems and Sandboxes; a create flow uses the Projects create flow).

Read the reference surfaces before proposing anything. Use the repo's own components and layouts. The `mastra-work` and `mastra-design` rules govern tokens, primitives and copy.

## 2. Enumerate states per surface

Every surface gets this checklist. Mark each state as covered, not applicable (with a reason), or missing:

- Loading: skeleton of the real layout, not a spinner
- Empty, first use: what it is, what to do next, one primary action
- Empty after filter or search: clear-filters action, no illustration
- Populated: the normal case at realistic and worst-case length
- Unsupported or disabled by plan or feature flag: say why
- Error: retry in place, keep the list and filters intact
- Partial data: a row or field that failed while others loaded
- Domain states: name every runtime state of the object (for a browser session, starting, running, idle, failed, ended). Show them with Status, the shared runtime-state primitive.

If a state has no real data yet, use a fixture. Do not skip it.

## 3. Check parity

Compare each surface with its reference on these points. A difference needs a stated reason, or it is a bug:

- Layout: header, toolbar, list or table, and detail page structure
- Actions: same verb, same placement, same icon-and-label rules, same confirm pattern for destructive actions
- Motion: same enter and exit timing, same hover and press behavior, same loading transition
- Status: runtime state uses Status everywhere, with the same labels and colors
- Notices: shown only when they add information the page does not already show
- Copy: sentence case, no middle-dot separators, no em dashes
- Keyboard and focus order

Record every mismatch in a table: surface, reference, what differs, and whether it is intended.

## 4. Build the state board

One local page lists every state of the area side by side. It must be navigable by keyboard: arrow keys step through states, with a visible position label, and T switches light and dark. Use the same mock fixtures the tests use. Build it only from existing shared primitives, and do not change tokens.

## 5. Approval gate

Send Justin the board and the parity table. Do not build the final pages until he approves the states. His changes go back into the board, and the board is the acceptance check.

## 6. Build and lock in

Build against the approved board. Each state gets a test. Run a screenshot pass at desktop width and at 320px, and check focus and keyboard order. Report state coverage in the PR body.

## Rules

- Do not invent a new pattern for a state a reference surface already handles.
- Do not change existing component tokens without Justin's explicit approval.
- Keep actions where the reference puts them, even if another placement looks better.
- Use Status for runtime state and Notice only when it adds information.
- A surface that cannot reach a state yet still gets that state on the board, marked as blocked and why.
