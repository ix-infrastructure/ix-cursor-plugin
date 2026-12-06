// Copyright 2026 Ix Infrastructure Inc.

// Recaptures the results in this directory. See README.md.
//
//   cd <mapped project> && node <this file> <this directory>
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const CALLS = [
  ["ix_callees", "ix_callees", {"symbol": "checkout"}],
  ["ix_callers", "ix_callers", {"symbol": "applyTax"}],
  ["ix_depends", "ix_depends", {"symbol": "sumPrices"}],
  ["ix_diff", "ix_diff", {"from_rev": 0, "to_rev": 1, "summary": true}],
  ["ix_explain", "ix_explain", {"symbol": "sumPrices"}],
  ["ix_health", "ix_health", {}],
  ["ix_history", "ix_history", {"target": "Store"}],
  ["ix_impact.leaf", "ix_impact", {"target": "sumPrices"}],
  ["ix_impact.container", "ix_impact", {"target": "Store"}],
  ["ix_imported_by", "ix_imported_by", {"symbol": "store.ts", "kind": "file"}],
  ["ix_imports", "ix_imports", {"symbol": "checkout.ts", "kind": "file"}],
  ["ix_inventory", "ix_inventory", {"kind": "function"}],
  ["ix_locate", "ix_locate", {"symbol": "Store"}],
  ["ix_overview", "ix_overview", {"target": "Store"}],
  ["ix_rank", "ix_rank", {"by": "callers", "kind": "function"}],
  ["ix_read", "ix_read", {"symbol": "applyTax"}],
  ["ix_search", "ix_search", {"term": "price"}],
  ["ix_smells", "ix_smells", {}],
  ["ix_stats", "ix_stats", {}],
  ["ix_subsystems", "ix_subsystems", {}],
  ["ix_text", "ix_text", {"pattern": "applyTax"}],
  ["ix_trace", "ix_trace", {"symbol": "main", "to": "sumPrices"}],
  ["ix_map", "ix_map", {}]
];

const outDir = process.argv[2];
if (!outDir) throw new Error("usage: node capture.mjs <out dir>");
const child = spawn("ix", ["mcp", "--tools=all"], { stdio: ["pipe", "pipe", "inherit"] });
const pending = new Map();
let buf = "";
let id = 0;
child.stdout.on("data", (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  }
});
const request = (method, params) =>
  new Promise((resolve) => {
    const i = ++id;
    pending.set(i, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n");
  });

await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "capture", version: "0" } });
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
for (const [file, name, args] of CALLS) {
  const msg = await request("tools/call", { name, arguments: args });
  if (msg.error) throw new Error(`${name}: ${JSON.stringify(msg.error)}`);
  const text = msg.result.content.map((c) => c.text).join("\n");
  writeFileSync(`${outDir}/${file}.txt`, text.endsWith("\n") ? text : text + "\n");
}
child.kill();
