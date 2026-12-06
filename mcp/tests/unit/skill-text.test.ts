// Copyright 2026 Ix Infrastructure Inc.

// The skills, agents, rules and shared notes are read by the model next to the
// results of `ix mcp --tools=all` (mcp.json), which answers in the CLI's
// line-oriented `--format llm` text. The plugin's own MCP server used to wrap
// every result as `{ok, tool, input, summary, data, evidence, timing_ms}`; that
// server is gone, so text that branches on those fields (or on the old JSON
// names inside `data`) points the model at things it never sees.
//
// `ix_briefing`, `ix_decisions` and `ix_decide` are listed by the CLI's MCP server only
// when Ix Pro is installed, so every mention of them must be conditional on
// the tool being available.

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

import { PLUGIN_ROOT } from "../helpers/cursor-hooks.js";

const MODEL_TEXT_DIRS = ["skills", "agents", "rules", "shared"];

function modelTextFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(md|mdc)$/.test(name)) out.push(path);
    }
  };
  for (const dir of MODEL_TEXT_DIRS) walk(join(PLUGIN_ROOT, dir));
  assert.ok(out.length > 0, "no skill/agent/rule text found");
  return out;
}

interface Line {
  file: string;
  n: number;
  text: string;
}

function lines(): Line[] {
  return modelTextFiles().flatMap((path) =>
    readFileSync(path, "utf8")
      .split("\n")
      .map((text, i) => ({ file: relative(PLUGIN_ROOT, path), n: i + 1, text })),
  );
}

const where = (l: Line): string => `${l.file}:${l.n}: ${l.text.trim()}`;

test("no text refers to the removed server's result envelope", () => {
  // The issue's acceptance grep, verbatim:
  //   grep -rn 'data\.\|facts\.\|risk_level\|nodes_visited\|`ok`' skills agents rules shared
  const acceptance = /data\.|facts\.|risk_level|nodes_visited|`ok`/;
  const hits = lines().filter((l) => acceptance.test(l.text)).map(where);
  assert.deepEqual(hits, []);
});

test("no text names a JSON field path or snake_case result field", () => {
  const hits: string[] = [];
  for (const l of lines()) {
    for (const m of l.text.matchAll(/`([^`]+)`/g)) {
      const token = m[1]!.trim();
      // `ok: false`, `ok: true` and friends: the old envelope's status flag.
      if (/^ok\b/.test(token)) hits.push(where(l));
      // `role.role`, `ix_explain.rendered.explanation`: a JSON path. File
      // names (`index.md`) are not.
      else if (/^[a-z_]\w*(\.[A-Za-z_]\w*)+$/.test(token) && !/\.(md|mdc|json|ts|js|sh)$/.test(token))
        hits.push(where(l));
      // `resolution_mode`, `children_by_kind`: a snake_case JSON key. MCP tool
      // names (`ix_callers`) are the one snake_case thing the model does see.
      else if (/^[a-z]+(_[a-z]+)+$/.test(token) && !token.startsWith("ix_")) hits.push(where(l));
    }
  }
  assert.deepEqual(hits, []);
});

test("Pro tools are only ever used conditionally", () => {
  const pro = /`?ix_(briefing|decisions|decide)\b`?/;
  const hits: string[] = [];
  for (const path of modelTextFiles()) {
    let heading = "";
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((text, i) => {
        if (/^#{1,6}\s/.test(text)) heading = text;
        if (!pro.test(text)) return;
        const conditional =
          /\[Pro\]/.test(heading) ||
          /\[Pro\]/.test(text) ||
          /\b(un)?available\b/i.test(text) ||
          /\bdo not call\b/i.test(text) ||
          // a row of the tier table in shared/cognitive-model.md
          /^\s*\|/.test(text);
        if (!conditional) hits.push(where({ file: relative(PLUGIN_ROOT, path), n: i + 1, text }));
      });
  }
  assert.deepEqual(hits, []);
});

test("no step probes for Pro by calling ix_briefing and reading its result", () => {
  // The CLI server does not list ix_briefing without Ix Pro, so "call it and
  // see" is a call to a tool that is not there. The check is the tool list.
  const hits = lines()
    .filter((l) => /(?<!not )call(ing)? `ix_briefing`/i.test(l.text) && !/not available|is available|if .*available/i.test(l.text))
    .map(where);
  assert.deepEqual(hits, []);
});

test("no text promises prose that ix_explain's llm output drops", () => {
  // The llm renderer omits the explanation and why-it-matters text; it prints
  // role, importance and edges records plus callers as `uses` records with
  // rel=caller.
  const hits = lines()
    .filter((l) => /why-it-matters|`ix_explain` explanation/i.test(l.text))
    .map(where);
  assert.deepEqual(hits, []);
});

test("impact guidance names the records ix_impact prints", () => {
  // A leaf target prints `counts callers= callees=`; only a container prints
  // `dependents=`. "the dependent count" alone has no answer for a leaf.
  const hits = lines()
    .filter((l) => /dependent count/i.test(l.text) && /ix_impact/.test(l.text))
    .map(where);
  assert.deepEqual(hits, []);
  for (const file of ["skills/ix-impact/SKILL.md", "agents/ix-safe-refactor-planner.md"]) {
    const text = readFileSync(join(PLUGIN_ROOT, file), "utf8");
    for (const rec of ["`risk=`", "`callers=`", "`dependents=`"]) assert.ok(text.includes(rec), `${file} should name ${rec}`);
  }
});

test("docs-mode names ix_explain's caller records as the CLI prints them", () => {
  // The llm renderer emits callers as `uses` records with rel=caller, not as
  // a separate "caller rows" block.
  const text = readFileSync(join(PLUGIN_ROOT, "rules/docs-mode.mdc"), "utf8");
  assert.ok(!/caller rows/i.test(text), "docs-mode should not say \"caller rows\"");
  assert.ok(text.includes("`uses` records with `rel=caller`"), "docs-mode should name `uses` records with `rel=caller`");
});

test("SPEC.md tool contract lists every tool that returns JSON", () => {
  // ix_smells always runs `ix smells --format json`; ix_context returns JSON
  // when structured: true. The rest of the JSON list is map, ingest and Pro.
  const spec = readFileSync(join(PLUGIN_ROOT, "SPEC.md"), "utf8");
  const contract = spec.split("\n").find((l) => l.startsWith("Most tools run their `ix` command"));
  assert.ok(contract, "SPEC.md should state the tool contract");
  for (const tool of ["ix_map", "ix_ingest", "ix_smells", "ix_context", "ix_briefing", "ix_decisions", "ix_decide"]) {
    assert.ok(contract.includes(`\`${tool}\``), `tool contract should name ${tool} as returning JSON`);
  }
  assert.ok(contract.includes("structured: true"), "tool contract should say ix_context returns JSON only when structured: true");
});

// ── Field names against captured `ix mcp` results ───────────────────────────
//
// tests/fixtures/mcp-results holds one real result per non-Pro tool the text
// names, captured from a released `ix mcp --tools=all` over a small mapped
// project (see the README there; `<tool>.<variant>.txt` when a tool answers
// in more than one shape, as ix_impact does for a leaf and a container).
// Every record or field the text tells the model to read from a tool's result
// must appear in that tool's captured result, so text that names a field the
// CLI does not print fails here instead of misleading the model.

const RESULTS_DIR = join(PLUGIN_ROOT, "mcp/tests/fixtures/mcp-results");
const PRO_TOOLS = new Set(["ix_briefing", "ix_decisions", "ix_decide"]);

function capturedResults(): Map<string, string[]> {
  const byTool = new Map<string, string[]>();
  for (const name of readdirSync(RESULTS_DIR)) {
    const m = /^(ix_[a-z_]+)(?:\.[a-z-]+)?\.txt$/.exec(name);
    if (!m) continue;
    const list = byTool.get(m[1]!) ?? [];
    list.push(readFileSync(join(RESULTS_DIR, name), "utf8"));
    byTool.set(m[1]!, list);
  }
  return byTool;
}

/** A record (`counts ...`, `uses ...`) or field (`risk=`) the text reads. */
interface FieldRef {
  name: string;
  /** For `rel=caller`: a value the field must be able to hold. */
  value?: string;
  /** Record-or-field: the bare word may be either. `key=` is a field only. */
  field: boolean;
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function fieldRefs(text: string): FieldRef[] {
  const refs: FieldRef[] = [];
  // `risk=`, `rel=caller`, `counts callers= callees=`
  for (const m of text.matchAll(/`([^`]+)`/g)) {
    // Only result-record shapes: lower-case words and `key=` / `key=value`.
    // Not flags (`--style=value`) or skill variables (`FULL=true`).
    if (!/^(?:[a-z_]+ )*[a-z_]+=[a-z_,]*(?: [a-z_]+=[a-z_,]*)*$/.test(m[1]!)) continue;
    for (const part of m[1]!.split(" ")) {
      const eq = part.indexOf("=");
      if (eq < 0) refs.push({ name: part, field: false });
      else {
        const value = part.slice(eq + 1);
        refs.push(value ? { name: part.slice(0, eq), value, field: true } : { name: part.slice(0, eq), field: true });
      }
    }
  }
  // "`uses` records", "`role` and `importance` fields"
  for (const m of text.matchAll(/`([a-z_]+)`(?:,? and `([a-z_]+)`)?\s+(?:records?|fields?)\b/g)) {
    for (const name of [m[1], m[2]]) if (name && !name.startsWith("ix_")) refs.push({ name, field: false });
  }
  // "the edges record"
  for (const m of text.matchAll(/\bthe ([a-z_]+) record\b(?=\s+(?:in|from|of|and)\b|[,.;:)])/g)) refs.push({ name: m[1]!, field: false });
  // "(from `facts`)": a result field. "from `ix_explain`" names a tool.
  for (const m of text.matchAll(/\bfrom `([a-z_]+)`/g)) if (!m[1]!.startsWith("ix_")) refs.push({ name: m[1]!, field: false });
  return refs;
}

function resultHas(result: string, ref: FieldRef): boolean {
  const n = esc(ref.name);
  if (ref.value !== undefined) {
    const v = esc(ref.value);
    return new RegExp(`(^|\\s)${n}=([^\\s]*,)?${v}(,|\\s|$)`, "m").test(result) || result.includes(`"${ref.name}":"${ref.value}"`);
  }
  const asField = new RegExp(`(^|\\s)${n}=`, "m").test(result) || result.includes(`"${ref.name}":`);
  const asRecord = new RegExp(`^${n}(\\s|$)`, "m").test(result);
  return asField || (!ref.field && asRecord);
}

const show = (ref: FieldRef): string => (ref.field ? `\`${ref.name}=${ref.value ?? ""}\`` : `\`${ref.name}\``);

/** Each line that reads a result field, with the tools it reads it from. */
function fieldReads(): { where: string; tools: string[]; refs: FieldRef[] }[] {
  const out: { where: string; tools: string[]; refs: FieldRef[] }[] = [];
  for (const path of modelTextFiles()) {
    let sectionTools: string[] = [];
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((text, i) => {
        if (/^#{1,6}\s/.test(text)) sectionTools = [];
        const lineTools = [...new Set(text.match(/\bix_[a-z]+(?:_[a-z]+)*\b/g) ?? [])];
        sectionTools = [...new Set([...sectionTools, ...lineTools])];
        const refs = fieldRefs(text);
        if (refs.length === 0) return;
        // The tools named on the line; failing that, the ones named so far in
        // its section ("call `ix_explain` ... For each, extract: ...").
        const tools = lineTools.length ? lineTools : sectionTools;
        out.push({ where: where({ file: relative(PLUGIN_ROOT, path), n: i + 1, text }), tools, refs });
      });
  }
  return out;
}

test("every non-Pro tool the text names has a captured result", () => {
  const captured = capturedResults();
  const named = new Set(lines().flatMap((l) => l.text.match(/\bix_[a-z]+(?:_[a-z]+)*\b/g) ?? []));
  const missing = [...named].filter((t) => !PRO_TOOLS.has(t) && !captured.has(t)).sort();
  assert.deepEqual(missing, [], `capture these into ${relative(PLUGIN_ROOT, RESULTS_DIR)}`);
});

test("every result field the text reads is in that tool's captured result", () => {
  const captured = capturedResults();
  const reads = fieldReads();
  // The check must see the reads it exists for; an extractor that finds
  // nothing would pass vacuously.
  const seen = new Set(reads.flatMap((r) => r.tools.flatMap((t) => r.refs.map((ref) => `${t} ${show(ref)}`))));
  for (const expected of ["ix_impact `risk=`", "ix_impact `callers=`", "ix_impact `dependents=`", "ix_explain `rel=caller`", "ix_explain `uses`", "ix_explain `edges`"]) {
    assert.ok(seen.has(expected), `expected the text to read ${expected}`);
  }

  const hits: string[] = [];
  for (const { where: at, tools, refs } of reads) {
    const checked = tools.filter((t) => !PRO_TOOLS.has(t));
    if (checked.length === 0) {
      // Only Pro tools there: CI cannot capture them. No tool at all: the
      // text reads a field without saying from what.
      if (tools.length === 0) hits.push(`${at}\n    reads ${refs.map(show).join(", ")} but names no tool`);
      continue;
    }
    const results = checked.flatMap((t) => captured.get(t) ?? []);
    for (const ref of refs) {
      if (!results.some((r) => resultHas(r, ref))) hits.push(`${at}\n    ${show(ref)} is not in the captured ${checked.join("/")} result`);
    }
  }
  assert.deepEqual(hits, []);
});

test("the field check rejects a field the CLI does not print", () => {
  const explain = capturedResults().get("ix_explain") ?? [];
  assert.ok(explain.length > 0);
  const has = (text: string): boolean[] => fieldRefs(text).map((ref) => explain.some((r) => resultHas(r, ref)));
  // The old envelope's names, as the text used to read them.
  assert.deepEqual(has("Caller/callee counts (from `facts`)"), [false]);
  assert.deepEqual(has("`risk_level` and `nodes_visited` fields"), [false, false]);
  assert.deepEqual(has("its callers as `uses` records with `rel=callee_of`"), [false, true]);
  // And accepts what it does print.
  assert.deepEqual(has("from the edges record: `edges callers= callees=`"), [true, true, true, true]);
});
