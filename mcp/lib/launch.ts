// Copyright 2026 Ix Infrastructure Inc.

// How the plugin finds and starts `ix`, on every platform.
//
// POSIX: unchanged. execFile/spawn get the bare name and search PATH
// themselves; findExecutable only answers "is it there" for checkHealth.
//
// Windows: the Ix installer puts `<home>\bin\ix.cmd` on PATH, which runs
// `<home>\cli\ix.cmd`, which runs `node "<main.js>" %*`. Node will not start a
// .cmd without a shell, and libuv's own PATH search only tries .com and .exe,
// so `execFile("ix")` fails there. `ix` is looked up on PATH with PATHEXT, then:
//
//   - an .exe starts directly;
//   - the installer layout above starts node with the CLI script and the
//     arguments as an argv array, with no shell at all (installerLaunch);
//   - any other .cmd/.bat starts through cmd.exe with every argument quoted so
//     that it stays data however many batch files pass it on (quoteCmdArg),
//     and with NoDefaultCurrentDirectoryInExePath set, so a bare `node` (or any
//     other bare name) in the batch file is looked up on PATH only, never in
//     the working directory, which is the user's workspace (childEnv).
//
// When `ix` is not found, nothing is started: a bare name handed to spawn would
// be looked up in the working directory before PATH. `git` is started by the
// absolute path of its .exe for the same reason (gitLaunch).
//
// Arguments include search patterns and paths from the agent's tool calls,
// so none is ever pasted into a command line raw.

import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join, posix, win32 } from "node:path";

export interface LaunchEnv {
  /** Defaults to process.platform. */
  platform?: NodeJS.Platform;
  /** Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

export interface IxLaunch {
  file: string;
  args: string[];
  /** True only for the cmd.exe wrapper, whose line is already quoted. */
  windowsVerbatimArguments: boolean;
  /** Variables the child needs on top of its environment; set on the cmd.exe route and for git on Windows. */
  extraEnv?: Record<string, string>;
}

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/** Windows environment names are case-insensitive; a copied env object is not. */
function envVar(env: NodeJS.ProcessEnv, name: string, win: boolean): string | undefined {
  if (!win) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

async function isExecutableFile(path: string, win: boolean): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    if (!win) await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

// PATH search hits, per process. Keyed on everything the search reads, so a
// changed PATH is searched again. A miss is not cached (ix installed later in
// the same process must still be found), nor is an explicit path (one stat).
const lookupCache = new Map<string, string>();

/**
 * The file a shell would run for `bin`, or null. A name containing a path
 * separator is checked as given; a bare name is searched on PATH (on Windows
 * with each PATHEXT extension, unless it already has one of them). Empty and
 * relative PATH entries are skipped, so nothing is ever picked up from the
 * working directory. Replaces `command -v`, which only exists in a POSIX shell.
 */
export async function findExecutable(bin: string, opts: LaunchEnv = {}): Promise<string | null> {
  const win = (opts.platform ?? process.platform) === "win32";
  const env = opts.env ?? process.env;
  if (!bin) return null;

  const pathVar = envVar(env, "PATH", win) ?? "";
  const pathExt = envVar(env, "PATHEXT", win) || DEFAULT_PATHEXT;
  const key = JSON.stringify([bin, win, pathVar, win ? pathExt : ""]);
  const cached = lookupCache.get(key);
  if (cached !== undefined) return cached;

  let names = [bin];
  if (win) {
    const exts = pathExt
      .split(";")
      .map((e) => e.trim())
      .filter(Boolean);
    const own = extname(bin).toUpperCase();
    names = own && exts.some((e) => e.toUpperCase() === own) ? [bin] : exts.map((e) => bin + e.toLowerCase());
  }

  const hasSeparator = win ? /[\\/]/.test(bin) : bin.includes("/");
  const isAbs = win ? win32.isAbsolute : posix.isAbsolute;
  const dirs = hasSeparator
    ? [""]
    : pathVar
        .split(win ? ";" : ":")
        .map((d) => (win ? d.trim().replace(/^"(.*)"$/, "$1") : d))
        .filter((d) => d && isAbs(d));

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = dir ? join(dir, name) : name;
      if (await isExecutableFile(candidate, win)) {
        if (!hasSeparator) lookupCache.set(key, candidate);
        return candidate;
      }
    }
  }
  return null;
}

// ── Installer layout: node + script, no shell ────────────────────────────────

// `node "<script>" %*` (optionally `@`-prefixed, node optionally quoted or a
// full path), the line the Ix release writes into cli\ix.cmd.
const NODE_LINE = /^\s*@?\s*(?:"([^"]+)"|([^\s"]+))\s+"([^"]+)"\s+%\*\s*$/;

/** The node binary the inner launcher names, resolved to an absolute path. */
async function resolveNode(named: string, opts: LaunchEnv): Promise<string | null> {
  if (!/^node(\.exe)?$/i.test(basename(named))) return null;
  if (win32.isAbsolute(named)) return (await isFile(named)) ? named : null;
  if (named !== basename(named)) return null;
  // The same `node` the .cmd would have run: the first node.exe on PATH.
  const onPath = await findExecutable("node.exe", opts);
  if (onPath) return onPath;
  // Else the Node this plugin runs on, if it is plain node (not an editor's runtime).
  return /^node(\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : null;
}

/** The CLI script cli\ix.cmd's node line runs, or null when the line is not the known shape. */
function scriptFromLine(line: string, cliDir: string): { node: string; script: string } | null {
  const m = NODE_LINE.exec(line);
  if (!m) return null;
  const node = (m[1] ?? m[2]) as string;
  let script = m[3] as string;
  if (/^%~dp0/i.test(script)) script = join(cliDir, ...script.slice(5).split(/[\\/]/));
  // Anything else cmd would expand is not a plain path; do not guess.
  if (script.includes("%") || node.includes("%")) return null;
  if (!win32.isAbsolute(script)) return null;
  return { node, script };
}

/**
 * When `resolved` is the installer's `<home>\bin\ix.cmd`, the node binary and
 * CLI script it ends up running, so `ix` can start with no cmd.exe at all.
 * Null for any other layout.
 */
export async function installerLaunch(
  resolved: string,
  opts: LaunchEnv = {},
): Promise<{ node: string; script: string } | null> {
  if (basename(resolved).toLowerCase() !== "ix.cmd") return null;
  const binDir = dirname(resolved);
  if (basename(binDir).toLowerCase() !== "bin") return null;
  const cliDir = join(dirname(binDir), "cli");
  const inner = join(cliDir, "ix.cmd");

  let text: string;
  try {
    if ((await stat(inner)).size > 64 * 1024) return null;
    text = await readFile(inner, "utf8");
  } catch {
    return null;
  }

  // Only the path written in the launcher is used; none is guessed.
  const found = text
    .split(/\r?\n/)
    .map((l) => scriptFromLine(l, cliDir))
    .find((x) => x !== null);
  if (!found || !(await isFile(found.script))) return null;

  const node = await resolveNode(found.node, opts);
  return node ? { node, script: found.script } : null;
}

// ── Any other .cmd/.bat: cmd.exe with depth-proof quoting ────────────────────

/**
 * One argument for a cmd.exe line that runs a batch file, quoted so it stays
 * one literal argument however many batch files re-expand it with %*.
 *
 * The scheme Rust's standard library uses for batch files: the argument is
 * always in double quotes, an inner `"` is written `""` (so cmd's quote state
 * never leaves the argument), backslashes before a quote or the end are
 * doubled for the program's own argv parser, and `%` is written `%%cd:~,%`,
 * which cmd's /c line expands back to a single `%` without expanding any
 * variable name after it. No carets: inside quotes cmd keeps them as data.
 * A line break cannot be carried through cmd at all, so it is refused.
 */
export function quoteCmdArg(arg: string): string {
  if (/[\r\n]/.test(arg)) {
    throw new Error("an argument with a line break cannot be passed through cmd.exe");
  }
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes++;
      out += ch;
      continue;
    }
    if (ch === '"') out += "\\".repeat(backslashes) + '"';
    else if (ch === "%") out += "%%cd:~,";
    backslashes = 0;
    out += ch;
  }
  return out + "\\".repeat(backslashes) + '"';
}

/**
 * `cmd.exe` starting the batch file `script` with `args`. /v:off so delayed
 * expansion (which a registry setting can turn on) never touches `!`;
 * /e:on for the `%cd:~,%` substring; /d to skip AutoRun; /s so cmd strips
 * exactly the outer quotes added here.
 */
export function batchLaunch(script: string, args: string[], opts: LaunchEnv = {}): IxLaunch {
  const win = (opts.platform ?? process.platform) === "win32";
  const env = opts.env ?? process.env;
  if (script.includes('"') || /[\r\n]/.test(script)) {
    throw new Error("the ix launcher path cannot be passed through cmd.exe");
  }
  const line = [`"${script.replace(/%/g, "%%cd:~,%")}"`, ...args.map(quoteCmdArg)].join(" ");
  return {
    file: envVar(env, "COMSPEC", win) || "cmd.exe",
    args: ["/e:on", "/d", "/v:off", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
    extraEnv: { NoDefaultCurrentDirectoryInExePath: "1" },
  };
}

/**
 * The environment to start `launch` with: undefined (inherit, as before) when
 * it needs nothing extra and no `base` is given, else a new object of `base`
 * (default process.env) plus `launch.extraEnv`. A key that differs from an
 * added one only in case is dropped first, since Windows names are
 * case-insensitive and a copied env object is not.
 */
export function childEnv(launch: IxLaunch, base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  const extra = launch.extraEnv ?? {};
  if (Object.keys(extra).length === 0 && base === undefined) return undefined;
  const env: NodeJS.ProcessEnv = { ...(base ?? process.env) };
  for (const name of Object.keys(extra)) {
    for (const key of Object.keys(env)) {
      if (key !== name && key.toUpperCase() === name.toUpperCase()) delete env[key];
    }
  }
  return Object.assign(env, extra);
}

// The installer layout found per launcher (and PATH, which picks node), per process.
const installerCache = new Map<string, { node: string; script: string }>();

function notFound(bin: string): Error {
  return Object.assign(new Error(`${bin} not found on PATH`), { code: "ENOENT" });
}

/**
 * How to start `git args...`. POSIX: the bare name, as before. Windows: the
 * absolute path of git.exe on PATH, or a throw when there is none. A git.cmd
 * or git.bat does not count, as cmd.exe could interpret the arguments.
 */
export async function gitLaunch(args: string[], opts: LaunchEnv = {}): Promise<IxLaunch> {
  const win = (opts.platform ?? process.platform) === "win32";
  if (!win) return { file: "git", args, windowsVerbatimArguments: false };
  const file = await findExecutable("git.exe", opts);
  if (!file || !/\.exe$/i.test(file)) throw notFound("git.exe");
  return {
    file,
    args,
    windowsVerbatimArguments: false,
    // Nor should a bare name git starts in turn come from the working directory.
    extraEnv: { NoDefaultCurrentDirectoryInExePath: "1" },
  };
}

/**
 * How to start `bin args...` on this platform. On Windows, throws when `bin`
 * is not found, and when the cmd.exe route is needed and an argument (a line
 * break) cannot be carried through it.
 */
export async function ixLaunch(bin: string, args: string[], opts: LaunchEnv = {}): Promise<IxLaunch> {
  const win = (opts.platform ?? process.platform) === "win32";
  if (!win) return { file: bin, args, windowsVerbatimArguments: false };

  const resolved = await findExecutable(bin, opts);
  if (!resolved) throw notFound(bin);
  if (!/\.(cmd|bat)$/i.test(resolved)) {
    return { file: resolved, args, windowsVerbatimArguments: false };
  }

  const key = JSON.stringify([resolved, envVar(opts.env ?? process.env, "PATH", win) ?? ""]);
  let direct = installerCache.get(key) ?? null;
  if (!direct) {
    direct = await installerLaunch(resolved, opts);
    // Only a found layout is remembered; a miss is checked again next time.
    if (direct) installerCache.set(key, direct);
  }
  if (direct) {
    return { file: direct.node, args: [direct.script, ...args], windowsVerbatimArguments: false };
  }
  return batchLaunch(resolved, args, opts);
}
