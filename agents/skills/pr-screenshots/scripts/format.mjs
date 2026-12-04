#!/usr/bin/env node
/**
 * Format existing local screenshots or recordings for a GitHub PR body.
 * Browser operation belongs to agent-browser; this script owns the
 * deterministic attachment markup, the ghost and flip for each changed pair,
 * the marker replacement contract, and the pre-publish --check.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { decodePng, ghostDiff } from "./ghost-diff.mjs";

export const MARKER_START = "<!-- before-and-after:start -->";
export const MARKER_END = "<!-- before-and-after:end -->";

const IMAGE_EXTENSIONS = new Set([".gif", ".jpeg", ".jpg", ".png", ".webp"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm"]);
const NO_CHANGE = "No visible change";

export function mediaKind(file) {
  const extension = extname(file).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (VIDEO_EXTENSIONS.has(extension)) return "video";
  throw new Error(`Unsupported media file "${file}"`);
}

export function localRef(file, cwd = process.cwd()) {
  const path = relative(cwd, resolve(cwd, file));
  if (path === ".." || path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
    throw new Error(`Media files must be inside the working directory: "${file}"`);
  }
  const ref = path.startsWith(".") ? path : `./${path}`;
  if (/\s/.test(ref)) throw new Error(`Media paths cannot contain whitespace: "${ref}"`);
  return ref;
}

export function buildPairs({ before = [], after = [], labels = [], beforeAlts = [], afterAlts = [] }) {
  if (after.length === 0) throw new Error("At least one --after file is required");
  if (before.length !== 0 && before.length !== after.length) {
    throw new Error("Provide either no --before files or one --before file for every --after file");
  }
  if (labels.length > after.length) throw new Error("Provide at most one --label for every --after file");

  return after.map((afterFile, index) => ({
    before: before.length ? before[index] : null,
    after: afterFile,
    label: labels[index] ?? null,
    beforeAlt: beforeAlts[index] ?? null,
    afterAlt: afterAlts[index] ?? null,
  }));
}

export function addMoved(pairs, cwd = process.cwd()) {
  for (const pair of pairs) {
    if (!pair.before || mediaKind(pair.after) !== "image" || extname(pair.after).toLowerCase() !== ".png") continue;
    const before = readFileSync(resolve(cwd, pair.before));
    const after = readFileSync(resolve(cwd, pair.after));
    const result = before.equals(after) ? undefined : ghostDiff(decodePng(before), decodePng(after));
    if (!result) {
      pair.moved = null;
      continue;
    }
    const stem = pair.after.slice(0, -extname(pair.after).length);
    pair.moved = { ghost: `${stem}-ghost.png`, flip: `${stem}-flip.gif` };
    writeFileSync(resolve(cwd, pair.moved.ghost), result.ghost);
    writeFileSync(resolve(cwd, pair.moved.flip), result.flip);
  }
  return pairs;
}

function movedCells(pair, cwd) {
  if (pair.moved === undefined) return [];
  if (pair.moved === null) return [NO_CHANGE, ""];
  const name = pair.afterAlt ?? `After${heading(pair.label)}`;
  return [imageRef(pair.moved.ghost, `What moved: ${name}`, cwd), imageRef(pair.moved.flip, `Old and new: ${name}`, cwd)];
}

function heading(label) {
  return label ? ` (${label})` : "";
}

function imageRef(file, alt, cwd) {
  return `![${alt}](${localRef(file, cwd)})`;
}

function githubAttachmentUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid GitHub attachment URL: "${value}"`);
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || !url.pathname.startsWith("/user-attachments/assets/")) {
    throw new Error(`Expected a https://github.com/user-attachments/assets/... URL: "${value}"`);
  }
  return url.href;
}

function renderImagePair(pair, cwd, lines) {
  const suffix = heading(pair.label);
  if (pair.before) {
    const moved = movedCells(pair, cwd);
    const extra = moved.length ? [" What moved |", " Old ⇄ New |"] : [];
    lines.push(
      `| Before${suffix} | After${suffix} |${extra.join("")}`,
      `|:---:|:---:|${":---:|".repeat(extra.length)}`,
      `| ${[imageRef(pair.before, pair.beforeAlt ?? "Before", cwd), imageRef(pair.after, pair.afterAlt ?? "After", cwd), ...moved].join(" | ")} |`,
      "",
    );
  } else {
    lines.push(`| Preview${suffix} |`, "|:---:|", `| ${imageRef(pair.after, pair.afterAlt ?? "Preview", cwd)} |`, "");
  }
}

function renderImageGrid(pairs, cwd, lines) {
  if (pairs.some((pair) => !pair.label)) throw new Error("--grid requires a --label for every pair");
  const hasBefore = pairs.some((pair) => pair.before);
  if (hasBefore && pairs.some((pair) => !pair.before)) {
    throw new Error("--grid requires a --before file for every pair or for none");
  }
  if (!hasBefore) {
    lines.push(`| | ${pairs.map((pair) => pair.label).join(" | ")} |`, `| --- |${" --- |".repeat(pairs.length)}`);
    lines.push(`| Preview | ${pairs.map((pair) => imageRef(pair.after, pair.afterAlt ?? `Preview ${pair.label}`, cwd)).join(" | ")} |`, "");
    return;
  }
  const withMoved = pairs.some((pair) => pair.moved !== undefined);
  lines.push(withMoved ? "| | Before | After | What moved | Old ⇄ New |" : "| | Before | After |", withMoved ? "| --- | --- | --- | --- | --- |" : "| --- | --- | --- |");
  for (const pair of pairs) {
    const cells = [imageRef(pair.before, pair.beforeAlt ?? `Before ${pair.label}`, cwd), imageRef(pair.after, pair.afterAlt ?? `After ${pair.label}`, cwd)];
    if (withMoved) cells.push(...(pair.moved === undefined ? ["", ""] : movedCells(pair, cwd)));
    lines.push(`| ${pair.label} | ${cells.join(" | ")} |`);
  }
  lines.push("");
}

function renderVideoPair(pair, cwd, lines) {
  const suffix = heading(pair.label);
  if (pair.before) {
    lines.push(`**Before${suffix}**`, "", imageRef(pair.before, "Before", cwd), "");
  }
  lines.push(`**${pair.before ? "After" : "Preview"}${suffix}**`, "", imageRef(pair.after, pair.before ? "After" : "Preview", cwd), "");
}

function renderVideoTablePair(pair, lines) {
  const suffix = heading(pair.label);
  const beforeUrl = pair.before ? githubAttachmentUrl(pair.before) : null;
  const afterUrl = githubAttachmentUrl(pair.after);
  lines.push("<table>", "  <tr>");
  if (beforeUrl) lines.push(`    <th>Before${suffix}</th>`);
  lines.push(`    <th>${beforeUrl ? "After" : "Preview"}${suffix}</th>`, "  </tr>", "  <tr>");
  if (beforeUrl) lines.push(`    <td><video src="${beforeUrl}" width="100%" controls></video></td>`);
  lines.push(`    <td><video src="${afterUrl}" width="100%" controls></video></td>`, "  </tr>", "</table>", "");
}

export function formatMarkdown(pairs, { attribution, cwd = process.cwd(), grid = false } = {}) {
  const lines = [MARKER_START];
  if (attribution) lines.push(`> Before/after by ${attribution}`, "");

  for (const pair of pairs) {
    const beforeKind = pair.before ? mediaKind(pair.before) : null;
    const afterKind = mediaKind(pair.after);
    if (beforeKind && beforeKind !== afterKind) {
      throw new Error(`Before and after must use the same media type: "${pair.before}" and "${pair.after}"`);
    }
    if (grid && afterKind !== "image") throw new Error("--grid supports images only");
    if (afterKind === "image" && !grid) renderImagePair(pair, cwd, lines);
    else if (afterKind !== "image") renderVideoPair(pair, cwd, lines);
  }
  if (grid) renderImageGrid(pairs, cwd, lines);

  lines.push(MARKER_END);
  return `${lines.join("\n").trim()}\n`;
}

export function formatVideoTables(pairs, { attribution } = {}) {
  const lines = [MARKER_START];
  if (attribution) lines.push(`> Before/after by ${attribution}`, "");
  for (const pair of pairs) renderVideoTablePair(pair, lines);
  lines.push(MARKER_END);
  return `${lines.join("\n").trim()}\n`;
}

export function attachList(pairs, { cwd = process.cwd() } = {}) {
  const files = pairs.flatMap((pair) => [pair.before, pair.after, pair.moved?.ghost, pair.moved?.flip]);
  return [...new Set(files.filter(Boolean).map((file) => localRef(file, cwd)))];
}

// A UI PR body is ready to publish only when its marked block shows every existing surface before and after,
// in both themes, with a ghost and flip (or an explicit no-change) for each pair.
export function checkBody(body, { published = false, singleTheme = false } = {}) {
  const start = body.indexOf(MARKER_START);
  const end = body.indexOf(MARKER_END);
  const block = start !== -1 && end > start ? body.slice(start, end) : body;
  const problems = [];
  const lines = block.split("\n").filter((line) => line.startsWith("|") && !/^\|[\s:|-]+\|$/.test(line));
  const hasVideo = /<video\s/.test(block) || /\.(mp4|mov|webm)\)/.test(block);
  if (!lines.some((line) => line.includes("![")) && !hasVideo) return ["No before-and-after screenshots. Run format.mjs and put its block in the body."];
  const image = /^(!\[[^\]]*\]\([^)\s]+\)|<img\s[^>]*>)$/;
  let header = "";
  let compared = 0;
  for (const line of lines) {
    if (!line.includes("![")) {
      header = line;
      continue;
    }
    if (!/\bBefore\b/.test(header)) continue;
    compared++;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    const row = cells[0] && !image.test(cells[0]) ? cells[0] : `Row ${compared}`;
    if (!/What moved/.test(header)) problems.push(`${row}: no What moved and Old ⇄ New columns. Rerun format.mjs with the --before files.`);
    else if (cells.at(-2) !== NO_CHANGE && !(image.test(cells.at(-2)) && image.test(cells.at(-1)))) problems.push(`${row}: a changed pair is missing its ghost and flip, or "${NO_CHANGE}".`);
  }
  if (!compared && !hasVideo && !/\| Preview\b/.test(block)) problems.push("No Before column. Existing UI needs a before capture from the base code.");
  if (!singleTheme && !hasVideo) {
    for (const theme of ["Light", "Dark"]) if (!new RegExp(`\\b${theme}\\b`, "i").test(block)) problems.push(`No ${theme} capture. Capture both themes, or pass --single-theme and say in the PR which theme the surface lacks.`);
  }
  if (/!\[(Before|After|Preview)( \w+)?\]\((?![^)]*\.(mp4|mov|webm)\))/.test(block)) problems.push("Generic alt text. Pass --before-alt and --after-alt for every pair.");
  if (published && /\]\(\.\//.test(block)) problems.push("The published block still has local ./ paths, so the attachments did not upload.");
  return problems;
}

export function replaceMarkedBlock(body, block) {
  const start = body.indexOf(MARKER_START);
  const end = body.indexOf(MARKER_END);

  if (start === -1 && end === -1) {
    const prefix = body.trimEnd();
    return prefix ? `${prefix}\n\n${block}` : block;
  }
  if (start === -1 || end === -1 || end < start) {
    throw new Error("PR body contains an incomplete before-and-after marker block");
  }
  if (
    body.indexOf(MARKER_START, start + MARKER_START.length) !== -1 ||
    body.indexOf(MARKER_END, end + MARKER_END.length) !== -1
  ) {
    throw new Error("PR body contains multiple before-and-after marker blocks");
  }

  const afterEnd = end + MARKER_END.length;
  const prefix = body.slice(0, start).trimEnd();
  const suffix = body.slice(afterEnd).trim();
  return [prefix, block.trim(), suffix].filter(Boolean).join("\n\n") + "\n";
}

function validateFiles(pairs, cwd) {
  for (const file of pairs.flatMap((pair) => [pair.before, pair.after]).filter(Boolean)) {
    const absolute = resolve(cwd, file);
    if (!existsSync(absolute)) throw new Error(`Media file does not exist: "${file}"`);
    mediaKind(file);
    localRef(file, cwd);
  }
}

function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      before: { type: "string", multiple: true },
      after: { type: "string", multiple: true },
      label: { type: "string", multiple: true },
      "before-alt": { type: "string", multiple: true },
      "after-alt": { type: "string", multiple: true },
      grid: { type: "boolean" },
      attribution: { type: "string" },
      "attach-list": { type: "boolean" },
      "body-file": { type: "string" },
      "before-video-url": { type: "string", multiple: true },
      "after-video-url": { type: "string", multiple: true },
      check: { type: "string" },
      published: { type: "boolean" },
      "single-theme": { type: "boolean" },
    },
  });

  if (values.check) {
    const problems = checkBody(readFileSync(values.check, "utf-8"), { published: values.published, singleTheme: values["single-theme"] });
    if (problems.length) throw new Error(`Not ready to publish:\n- ${problems.join("\n- ")}`);
    process.stdout.write("Before-and-after block is complete.\n");
    return;
  }

  const localMode = (values.after?.length ?? 0) > 0 || (values.before?.length ?? 0) > 0;
  const videoTableMode = (values["after-video-url"]?.length ?? 0) > 0 || (values["before-video-url"]?.length ?? 0) > 0;
  if (localMode === videoTableMode) {
    throw new Error("Provide local --after files or final --after-video-url attachments, but not both");
  }

  const pairs = videoTableMode
    ? buildPairs({ before: values["before-video-url"], after: values["after-video-url"], labels: values.label })
    : buildPairs({
        before: values.before,
        after: values.after,
        labels: values.label,
        beforeAlts: values["before-alt"],
        afterAlts: values["after-alt"],
      });
  if (!videoTableMode) {
    validateFiles(pairs, process.cwd());
    addMoved(pairs);
  }

  if (values["attach-list"]) {
    if (videoTableMode) throw new Error("--attach-list requires local media files");
    process.stdout.write(`${attachList(pairs).join("\n")}\n`);
    return;
  }

  const block = videoTableMode
    ? formatVideoTables(pairs, { attribution: values.attribution })
    : formatMarkdown(pairs, { attribution: values.attribution, grid: values.grid });
  if (values["body-file"]) {
    process.stdout.write(replaceMarkedBlock(readFileSync(values["body-file"], "utf-8"), block));
  } else {
    process.stdout.write(block);
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").at(-1))) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exit(1);
  }
}
