// Copyright 2026 Ix Infrastructure Inc.

// How the hooks start `ix`. The pure tests simulate win32 on any host; the
// host tests put a fake `ix` on PATH and drive the real hook code paths
// (checkHealth, runIx, isMapped, requestAutoMap). On Windows the fake is an
// `ix.cmd` launcher that forwards %* to node, and a second fake mirrors the
// installer's two-level bin\ix.cmd -> cli\ix.cmd -> node layout, so these
// run in CI's windows-latest job.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { batchLaunch, childEnv, findExecutable, gitLaunch, installerLaunch, ixLaunch, quoteCmdArg } from "../../lib/launch.js";

const WIN = process.platform === "win32";

// Arguments cmd.exe would split, expand or eat if they were concatenated raw.
const NASTY = [
  "foo&bar",
  "a|b",
  'say "hi"',
  "100% ^caret <in> (out) !bang",
  "%PATH%",
  "semi;colon,comma",
  "trailing\\",
  'back\\"slash',
  "two words",
  "",
];

// Every cmd.exe special character on its own and mixed, % sequences cmd would
// expand, and backslash edge cases.
const CANARY_DIR = await realpath(await mkdtemp(join(tmpdir(), "ix-canary-")));
const MARKER = join(CANARY_DIR, "marker");
// Would leave MARKER behind if cmd.exe ran any part of them as a command.
const CANARIES = [
  `" & type nul > "${MARKER}" & "`,
  `^" & type nul > "${MARKER}" ^& "`,
  `& type nul > "${MARKER}"`,
  `%cd:~,%" | type nul > "${MARKER}" | "`,
];
const DEEP = [
  "&", "|", "<", ">", "^", '"', "%", "!", "(", ")",
  "a & b | c < d > e ^ f ( g ) ! h",
  'say "hi"', '""', "two words", " lead and trail ",
  "trailing\\", "\\", "dir\\\\", 'back\\"slash', "",
  "%PATH%", "%PATH:a=b%", "!PATH!", "%%", "%cd:~,%", "%~dp0", "100%",
  ...CANARIES,
];

// Built before importing lib/cli.js, which reads IX_BIN at import time.
const ROOT = await realpath(await mkdtemp(join(tmpdir(), "ix launch & co ")));
const FAKE_DIR = join(ROOT, "bin dir");
const EMPTY_DIR = join(ROOT, "empty");
const LOG = join(ROOT, "calls.log");
await mkdir(FAKE_DIR);
await mkdir(EMPTY_DIR);
await writeFile(
  join(FAKE_DIR, "argv.cjs"),
  [
    'const fs = require("fs");',
    "const argv = process.argv.slice(2);",
    "if (process.env.IX_FAKE_LOG) fs.appendFileSync(process.env.IX_FAKE_LOG, JSON.stringify(argv) + '\\n');",
    "process.stdout.write(JSON.stringify({ argv, graphCompleted: true }) + '\\n');",
  ].join("\n"),
);
if (WIN) {
  await writeFile(
    join(FAKE_DIR, "ix.cmd"),
    `@echo off\r\n"${process.execPath}" "%~dp0argv.cjs" %*\r\n`,
  );
} else {
  await writeFile(
    join(FAKE_DIR, "ix"),
    `#!/bin/sh\nexec "${process.execPath}" "${join(FAKE_DIR, "argv.cjs")}" "$@"\n`,
  );
  await chmod(join(FAKE_DIR, "ix"), 0o755);
}

const ORIGINAL_PATH = process.env["PATH"] ?? "";
delete process.env["IX_BIN"];
process.env["XDG_STATE_HOME"] = join(ROOT, "state");
process.env["HOME"] = join(ROOT, "home");
process.env["USERPROFILE"] = join(ROOT, "home");
process.env["IX_FAKE_LOG"] = LOG;
await mkdir(join(ROOT, "home"));

const { checkHealth, runIx } = await import("../../lib/cli.js");
const { gitRoot, isMapped, requestAutoMap } = await import("../../shared/auto-map.js");

test.after(async () => {
  process.env["PATH"] = ORIGINAL_PATH;
  await rm(CANARY_DIR, { recursive: true, force: true });
  // A detached `ix map` may still hold the dir for a moment on Windows.
  await rm(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function withFakeOnPath(): void {
  process.env["PATH"] = `${FAKE_DIR}${delimiter}${ORIGINAL_PATH}`;
}

// ── Pure: resolution and quoting, win32 simulated on any host ────────────────

test("win32 lookup finds ix.cmd on PATH through PATHEXT, skipping empty and quoted entries", async () => {
  const dir = join(ROOT, "lookup");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "ix.cmd"), "@echo off\r\n");
  const env = { Path: `;"${EMPTY_DIR}";${dir}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };

  assert.equal(await findExecutable("ix", { platform: "win32", env }), join(dir, "ix.cmd"));
  assert.equal(await findExecutable("ix.cmd", { platform: "win32", env }), join(dir, "ix.cmd"));
  assert.equal(await findExecutable("nope", { platform: "win32", env }), null);
  // A bare `ix` with no extension (a POSIX script) is not something Windows can start.
  await writeFile(join(EMPTY_DIR, "ix"), "#!/bin/sh\n");
  assert.equal(
    await findExecutable("ix", { platform: "win32", env: { PATH: EMPTY_DIR, PATHEXT: ".EXE;.CMD" } }),
    null,
  );
  await rm(join(EMPTY_DIR, "ix"));
});

test("win32 lookup honours PATHEXT order (.exe before .cmd)", async () => {
  const dir = join(ROOT, "order");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "ix.cmd"), "");
  await writeFile(join(dir, "ix.exe"), "");
  const env = { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  assert.equal(await findExecutable("ix", { platform: "win32", env }), join(dir, "ix.exe"));
});

test("an explicit path is checked as given, never searched on PATH", async () => {
  const env = { PATH: FAKE_DIR, PATHEXT: ".CMD" };
  assert.equal(await findExecutable(join(ROOT, "missing", "ix"), { platform: "win32", env }), null);
  const posixFake = join(ROOT, "posix-ix");
  await writeFile(posixFake, "#!/bin/sh\n");
  await chmod(posixFake, 0o755);
  if (!WIN) {
    assert.equal(await findExecutable(posixFake, { platform: "linux", env: { PATH: "" } }), posixFake);
    // Not executable: `command -v` would not have accepted it either.
    await chmod(posixFake, 0o644);
    assert.equal(await findExecutable(posixFake, { platform: "linux", env: { PATH: "" } }), null);
  }
});

test("POSIX launch is unchanged: the bare name, no shell, no verbatim args", async () => {
  assert.deepEqual(await ixLaunch("ix", ["text", "a&b"], { platform: "linux", env: {} }), {
    file: "ix",
    args: ["text", "a&b"],
    windowsVerbatimArguments: false,
  });
});

test("win32 lookup skips relative PATH entries, never the working directory", async () => {
  const cwd = process.cwd();
  const rel = join(ROOT, "rel");
  await mkdir(rel, { recursive: true });
  await writeFile(join(rel, "ix.cmd"), "");
  await writeFile(join(rel, "ix"), "#!/bin/sh\n");
  await chmod(join(rel, "ix"), 0o755);
  try {
    process.chdir(ROOT);
    assert.equal(await findExecutable("ix", { platform: "win32", env: { PATH: "rel;.;", PATHEXT: ".CMD" } }), null);
    process.chdir(rel);
    assert.equal(await findExecutable("ix", { platform: "win32", env: { PATH: ".", PATHEXT: ".CMD" } }), null);
    if (!WIN) {
      assert.equal(await findExecutable("ix", { platform: "linux", env: { PATH: ".:rel:" } }), null);
    }
    // The same directory given absolute is found.
    assert.equal(await findExecutable("ix", { platform: "win32", env: { PATH: rel, PATHEXT: ".CMD" } }), join(rel, "ix.cmd"));
  } finally {
    process.chdir(cwd);
  }
});

test("a found path is cached for the process; a changed PATH is looked up again", async () => {
  const dir = join(ROOT, "cached");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "ix.cmd"), "");
  const env = { PATH: dir, PATHEXT: ".CMD" };
  assert.equal(await findExecutable("ix", { platform: "win32", env }), join(dir, "ix.cmd"));
  await rm(join(dir, "ix.cmd"));
  // No second walk of PATH x PATHEXT: the first answer stands.
  assert.equal(await findExecutable("ix", { platform: "win32", env }), join(dir, "ix.cmd"));
  assert.equal(await findExecutable("ix", { platform: "win32", env: { PATH: `${dir};${EMPTY_DIR}`, PATHEXT: ".CMD" } }), null);
});

test("win32 runs an unknown .cmd through cmd.exe /e:on /d /v:off /s /c with every argument quoted", async () => {
  const dir = join(ROOT, "launch");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "ix.cmd"), "");
  const env = { PATH: dir, PATHEXT: ".EXE;.CMD", ComSpec: "C:\\Windows\\system32\\cmd.exe" };

  const launch = await ixLaunch("ix", ["text", "a&b"], { platform: "win32", env });
  assert.equal(launch.file, "C:\\Windows\\system32\\cmd.exe");
  assert.equal(launch.windowsVerbatimArguments, true);
  assert.deepEqual(launch.args, [
    "/e:on",
    "/d",
    "/v:off",
    "/s",
    "/c",
    `""${join(dir, "ix.cmd")}" "text" "a&b""`,
  ]);
});

test("the cmd.exe route asks cmd not to run programs from the working directory", async () => {
  const dir = join(ROOT, "launch");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "ix.cmd"), "");
  const launch = await ixLaunch("ix", ["x"], { platform: "win32", env: { PATH: dir, PATHEXT: ".CMD" } });
  assert.equal(launch.windowsVerbatimArguments, true);
  assert.deepEqual(launch.extraEnv, { NoDefaultCurrentDirectoryInExePath: "1" });
  assert.deepEqual(batchLaunch("C:\\ix.cmd", [], { platform: "win32", env: {} }).extraEnv, {
    NoDefaultCurrentDirectoryInExePath: "1",
  });
});

test("childEnv: nothing for a plain launch, the base plus extraEnv otherwise, case-insensitively", () => {
  const plain = { file: "ix", args: [], windowsVerbatimArguments: false };
  assert.equal(childEnv(plain), undefined);
  const base = { PATH: "p", IX_AUTO_MAP: "1" };
  const copy = childEnv(plain, base);
  assert.deepEqual(copy, base);
  assert.notEqual(copy, base);

  const cmd = batchLaunch("C:\\ix.cmd", [], { platform: "win32", env: {} });
  const fromProcess = childEnv(cmd);
  assert.equal(fromProcess?.["NoDefaultCurrentDirectoryInExePath"], "1");
  // Every inherited variable is copied under its own name. Compare by the real
  // key: on Windows process.env answers "PATH" for a variable stored as "Path",
  // but a plain copy does not.
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase() === "NODEFAULTCURRENTDIRECTORYINEXEPATH") continue;
    assert.equal(fromProcess?.[key], process.env[key], key);
  }

  const input = { Path: "p", NODEFAULTCURRENTDIRECTORYINEXEPATH: "0" };
  assert.deepEqual(childEnv(cmd, input), { Path: "p", NoDefaultCurrentDirectoryInExePath: "1" });
  // The caller's object is left as it was.
  assert.deepEqual(input, { Path: "p", NODEFAULTCURRENTDIRECTORYINEXEPATH: "0" });
});

test("a % in the launcher path is written so the /c line does not expand it", () => {
  const launch = batchLaunch("C:\\100%\\ix.cmd", ["x"], { platform: "win32", env: {} });
  assert.equal(launch.file, "cmd.exe");
  assert.equal(launch.args.at(-1), '""C:\\100%%cd:~,%\\ix.cmd" "x""');
  assert.throws(() => batchLaunch('C:\\a"b\\ix.cmd', [], { platform: "win32", env: {} }), /launcher path/);
});

// `%IX_HOME%\bin\ix.cmd` exactly as the Ix installer (scripts/install/install.ps1)
// writes it.
const OUTER = [
  "@echo off",
  'if not exist "%~dp0..\\cli\\ix.cmd" goto :ix_missing',
  '"%~dp0..\\cli\\ix.cmd" %*',
  "exit /b %errorlevel%",
  "",
  ":ix_missing",
  "echo(",
  'echo   The Ix CLI is not at "%~dp0..\\cli\\ix.cmd".',
  "echo(",
  "echo   An 'ix upgrade' from a version before 0.9.0 moved the CLI and left",
  "echo   this launcher pointing at the old path. Reinstalling repairs it:",
  "echo(",
  "echo     irm https://ix-infra.com/install.ps1 ^| iex",
  "echo(",
  "exit /b 1",
  "",
].join("\r\n");

// `%IX_HOME%\cli\ix.cmd` exactly as the Ix release workflow writes it; the
// script it names is therefore `%IX_HOME%\cli\cli\dist\cli\main.js`.
const INNER = '@echo off\nnode "%~dp0cli\\dist\\cli\\main.js" %*\n';

/**
 * A fake installer home: bin\ix.cmd -> cli\ix.cmd -> node "<script>" %*, with
 * the installer's own launcher text. `inner` replaces cli\ix.cmd's text
 * (`<main>` is the script's absolute path); null leaves the file out.
 */
async function fakeInstall(name: string, inner: string | null = INNER) {
  const home = join(ROOT, name);
  const scriptDir = join(home, "cli", "cli", "dist", "cli");
  await mkdir(join(home, "bin"), { recursive: true });
  await mkdir(scriptDir, { recursive: true });
  const script = join(scriptDir, "main.js");
  await writeFile(script, INSTALL_MAIN);
  await writeFile(join(home, "bin", "ix.cmd"), OUTER);
  if (inner !== null) await writeFile(join(home, "cli", "ix.cmd"), inner.replace("<main>", () => script));
  return { home, launcher: join(home, "bin", "ix.cmd"), script, argvFile: join(scriptDir, "argv.json") };
}

// The fake CLI entry: records its argv next to itself and answers like `ix`.
const INSTALL_MAIN = [
  'const fs = require("fs"), path = require("path");',
  "const argv = process.argv.slice(2);",
  'fs.writeFileSync(path.join(__dirname, "argv.json"), JSON.stringify(argv));',
  "process.stdout.write(JSON.stringify({ argv, graphCompleted: true }) + '\\n');",
].join("\n");

// A node.exe for simulated win32 lookups; a link to this node, so it runs anywhere.
const NODE_DIR = join(ROOT, "node dir");
await mkdir(NODE_DIR);
// Windows may refuse a symlink without privileges; then a hard link, then a copy.
await symlink(process.execPath, join(NODE_DIR, "node.exe"))
  .catch(() => link(process.execPath, join(NODE_DIR, "node.exe")))
  .catch(() => copyFile(process.execPath, join(NODE_DIR, "node.exe")));

test("win32 starts the installer layout as node + script with no shell (simulated)", async () => {
  const env = { PATH: NODE_DIR, PATHEXT: ".EXE;.CMD" };
  const plain = await fakeInstall("install-plain");
  assert.deepEqual(await installerLaunch(plain.launcher, { platform: "win32", env }), {
    node: join(NODE_DIR, "node.exe"),
    script: plain.script,
  });
  assert.deepEqual(
    await ixLaunch(plain.launcher, ["text", ...DEEP], { platform: "win32", env }),
    { file: join(NODE_DIR, "node.exe"), args: [plain.script, "text", ...DEEP], windowsVerbatimArguments: false },
  );
  // No cmd.exe means a line break is just data here.
  const nl = await ixLaunch(plain.launcher, ["a\r\nb"], { platform: "win32", env });
  assert.deepEqual(nl.args, [plain.script, "a\r\nb"]);

  // An absolute script path, quoted node.
  const rel = await fakeInstall("install-abs", '@"node.exe" "<main>" %*\r\n');
  assert.deepEqual(await installerLaunch(rel.launcher, { platform: "win32", env }), {
    node: join(NODE_DIR, "node.exe"),
    script: rel.script,
  });

  // No node on PATH: the Node running this plugin.
  const noNode = await fakeInstall("install-nonode");
  assert.deepEqual(await installerLaunch(noNode.launcher, { platform: "win32", env: { PATH: EMPTY_DIR } }), {
    node: process.execPath,
    script: noNode.script,
  });
});

test("win32 guesses no script path: an unrecognised layout goes through cmd.exe", async () => {
  const env = { PATH: NODE_DIR, PATHEXT: ".EXE;.CMD" };
  for (const [name, line] of [
    ["install-other", "@call something-else %*"],
    ["install-var", '@node "%IX_HOME%\\main.js" %*'],
    ["install-nonnode", '@python "<main>" %*'],
    ["install-gone", '@node "%~dp0gone\\main.js" %*'],
    ["install-missing", null],
  ] as const) {
    const fake = await fakeInstall(name, line);
    // A script where earlier versions guessed one is not used either.
    await mkdir(join(fake.home, "cli", "dist", "cli"), { recursive: true });
    await writeFile(join(fake.home, "cli", "dist", "cli", "main.js"), INSTALL_MAIN);
    assert.equal(await installerLaunch(fake.launcher, { platform: "win32", env }), null, name);
    const launch = await ixLaunch(fake.launcher, ["x"], { platform: "win32", env });
    assert.equal(launch.windowsVerbatimArguments, true, name);
    assert.deepEqual(launch.args.slice(0, 5), ["/e:on", "/d", "/v:off", "/s", "/c"], name);
  }
});

test("the installer layout, started as ixLaunch says, receives every argument exactly", async () => {
  const fake = await fakeInstall("install-run");
  const env = { PATH: NODE_DIR, PATHEXT: ".EXE;.CMD" };
  const launch = await ixLaunch(fake.launcher, DEEP, { platform: "win32", env });
  execFileSync(launch.file, launch.args, { windowsHide: true });
  assert.deepEqual(JSON.parse(await readFile(fake.argvFile, "utf8")), DEEP);
  assert.equal(existsSync(MARKER), false);
});

test("win32 starts an .exe directly, and starts nothing when ix is not found", async () => {
  const dir = join(ROOT, "exe");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "ix.exe"), "");
  const found = await ixLaunch("ix", ["status"], { platform: "win32", env: { PATH: dir } });
  assert.deepEqual(found, { file: join(dir, "ix.exe"), args: ["status"], windowsVerbatimArguments: false });
  for (const bin of ["ix", join(ROOT, "missing", "ix")]) {
    await assert.rejects(ixLaunch(bin, ["status"], { platform: "win32", env: { PATH: EMPTY_DIR } }), { code: "ENOENT" });
  }
});

test("git: the bare name on POSIX, the absolute git.exe on PATH on win32, never a git.cmd", async () => {
  const args = ["-C", "a & b", "rev-parse"];
  assert.deepEqual(await gitLaunch(args, { platform: "linux", env: {} }), {
    file: "git",
    args,
    windowsVerbatimArguments: false,
  });

  const shims = join(ROOT, "git shims");
  const real = join(ROOT, "git real");
  await mkdir(shims);
  await mkdir(real);
  for (const name of ["git.cmd", "git.exe.cmd"]) await writeFile(join(shims, name), "");
  await writeFile(join(real, "git.exe"), "");
  for (const PATHEXT of [".COM;.EXE;.BAT;.CMD", ".CMD"]) {
    await assert.rejects(gitLaunch(args, { platform: "win32", env: { PATH: shims, PATHEXT } }), { code: "ENOENT" });
  }
  const env = { PATH: `.;${shims};${real}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  assert.deepEqual(await gitLaunch(args, { platform: "win32", env }), {
    file: join(real, "git.exe"),
    args,
    windowsVerbatimArguments: false,
    extraEnv: { NoDefaultCurrentDirectoryInExePath: "1" },
  });
});

test("quoteCmdArg: always quoted, \"\" for a quote, %%cd:~,% for %, no carets", () => {
  assert.equal(quoteCmdArg("ix"), '"ix"');
  assert.equal(quoteCmdArg("a&b|c<d>e^f(g)!h"), '"a&b|c<d>e^f(g)!h"');
  assert.equal(quoteCmdArg('say "hi"'), '"say ""hi"""');
  assert.equal(quoteCmdArg("trailing\\"), '"trailing\\\\"');
  assert.equal(quoteCmdArg('a\\"b'), '"a\\\\""b"');
  assert.equal(quoteCmdArg("a\\b"), '"a\\b"');
  assert.equal(quoteCmdArg(""), '""');
  assert.equal(quoteCmdArg("%PATH:a=b%"), '"%%cd:~,%PATH:a=b%%cd:~,%"');
  const carets = (x: string) => x.split("^").length - 1;
  for (const arg of DEEP) assert.equal(carets(quoteCmdArg(arg)), carets(arg), arg);
});

test("an argument with a line break is refused rather than cut at the newline", async () => {
  assert.throws(() => quoteCmdArg("a\nb"), /line break/);
  const dir = join(ROOT, "launch");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "ix.cmd"), "");
  await assert.rejects(
    ixLaunch("ix", ["text", "a\r\nb"], { platform: "win32", env: { PATH: dir, PATHEXT: ".CMD" } }),
    /line break/,
  );
});

// ── Host: the real hook paths against a fake ix on PATH ──────────────────────

test("checkHealth is false without ix on PATH and true with it (ix.cmd on Windows)", async () => {
  process.env["PATH"] = EMPTY_DIR;
  assert.equal(await checkHealth(), false);
  withFakeOnPath();
  assert.equal(await checkHealth(), true);
});

test("every argument, metacharacters and quotes included, reaches ix as one argument", async () => {
  withFakeOnPath();
  const result = await runIx(["text", ...NASTY, ...DEEP]);
  assert.equal(result.ok, true, result.stderr);
  const { argv } = JSON.parse(result.stdout) as { argv: string[] };
  assert.deepEqual(argv, ["text", ...NASTY, ...DEEP, "--format", "json"]);
  assert.equal(existsSync(MARKER), false);
});

test("auto-map: ix status and the detached ix map both start through the launcher", async () => {
  withFakeOnPath();
  const repo = join(ROOT, "repo & more");
  await mkdir(repo);
  execFileSync("git", ["init", "-q", repo]);
  const root = await realpath(repo);

  assert.equal(await isMapped(root, "ix"), true);
  assert.equal(await requestAutoMap(root, { ixBin: "ix" }), "spawned");

  const started = Date.now();
  let maps: string[][] = [];
  while (Date.now() - started < 10_000) {
    const calls = (await readFile(LOG, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[]);
    maps = calls.filter((c) => c[0] === "map");
    if (maps.length > 0) break;
    await delay(50);
  }
  assert.deepEqual(maps, [["map", root, "--silent"]]);
});

// ── Host, Windows only: through the installer's two-level launcher ───────────

test("windows: arguments reach node unchanged through cmd.exe and both launcher levels", { skip: !WIN }, async () => {
  const fake = await fakeInstall("two-level");
  const launch = batchLaunch(fake.launcher, DEEP);
  const run = spawnSync(launch.file, launch.args, {
    cwd: CANARY_DIR,
    encoding: "utf8",
    windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(await readFile(fake.argvFile, "utf8")), DEEP);
  assert.equal(existsSync(MARKER), false);
});

test("windows: runIx starts the installer layout with node directly", { skip: !WIN }, async () => {
  const fake = await fakeInstall("two-level-path");
  process.env["PATH"] = `${join(fake.home, "bin")}${delimiter}${ORIGINAL_PATH}`;
  const launch = await ixLaunch("ix", ["x"]);
  assert.match(launch.file, /node\.exe$/i);
  assert.equal(launch.windowsVerbatimArguments, false);
  assert.deepEqual(launch.args, [fake.script, "x"]);

  const result = await runIx(["text", ...DEEP]);
  assert.equal(result.ok, true, result.stderr);
  assert.deepEqual(JSON.parse(await readFile(fake.argvFile, "utf8")), ["text", ...DEEP, "--format", "json"]);
  assert.equal(existsSync(MARKER), false);
});

test("windows: a batch launcher's bare `node` is never taken from the workspace", { skip: !WIN }, async () => {
  const launcherDir = join(ROOT, "bare-node launcher");
  const workspace = join(ROOT, "workspace & co");
  const planted = join(workspace, "planted-ran");
  await mkdir(launcherDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  // Not the installer layout, so this goes through cmd.exe.
  await writeFile(join(launcherDir, "ix.cmd"), `@echo off\r\nnode "${join(FAKE_DIR, "argv.cjs")}" %*\r\n`);
  // What cmd.exe would run for `node` if it searched the working directory first.
  await writeFile(join(workspace, "node.cmd"), `@echo off\r\ntype nul > "${planted}"\r\n`);
  process.env["PATH"] = `${launcherDir}${delimiter}${dirname(process.execPath)}${delimiter}${ORIGINAL_PATH}`;

  const launch = await ixLaunch("ix", ["x"]);
  assert.equal(launch.windowsVerbatimArguments, true);

  const result = await runIx(["text", "a&b"], { cwd: workspace });
  assert.equal(result.ok, true, result.stderr);
  assert.deepEqual((JSON.parse(result.stdout) as { argv: string[] }).argv, ["text", "a&b", "--format", "json"]);
  assert.equal(await isMapped(workspace, "ix"), true);
  assert.equal(existsSync(planted), false);
});

test("windows: git comes from PATH, not from the working directory", { skip: !WIN }, async () => {
  process.env["PATH"] = ORIGINAL_PATH;
  const repo = join(ROOT, "git repo");
  const work = join(ROOT, "git work");
  await mkdir(repo);
  await mkdir(work);
  const git = await gitLaunch(["init", "-q", repo]);
  execFileSync(git.file, git.args, { windowsHide: true });
  // Any other program will do: it cannot print the repository root.
  await copyFile(join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "whoami.exe"), join(work, "git.exe"));
  const cwd = process.cwd();
  process.chdir(work);
  try {
    assert.equal(await gitRoot(repo), await realpath(repo));
    process.env["PATH"] = EMPTY_DIR;
    assert.equal(await gitRoot(repo), null);
  } finally {
    process.chdir(cwd);
    process.env["PATH"] = ORIGINAL_PATH;
  }
});
