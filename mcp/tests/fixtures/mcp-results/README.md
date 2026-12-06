# Captured `ix mcp` results

One real result per non-Pro tool that the skills, agents, rules and shared notes name, as `ix mcp --tools=all` (the
server `mcp.json` registers) returns it. `tests/unit/skill-text.test.ts` checks that every record or field the text
tells the model to read from a tool's result (`risk=`, `counts callers= callees=`, `uses` records with `rel=caller`, ...)
appears in that tool's file here, and that every non-Pro tool the text names has a file. A tool that answers in more
than one shape has one file per shape: `ix_impact.leaf.txt` (a function) and `ix_impact.container.txt` (a class).

Pro tools (`ix_briefing`, `ix_decisions`, `ix_decide`) are not here: they need Ix Pro.

Captured with the released ix 0.14.0 against a local backend, from a three-file TypeScript project
(`src/store.ts`: `Item`, `Store` with `add` and `total`, `sumPrices`; `src/checkout.ts`: `checkout`, `applyTax`, `quote`;
`src/main.ts`: `main`), after `ix map`. The calls and their arguments are in `capture.mjs`.

To recapture after an Ix release changes its output: map such a project, then, from its root with `ix` on PATH,
`node <path to>/capture.mjs <path to this directory>`. If the field check then fails, fix the skill text, not the
captured result.
