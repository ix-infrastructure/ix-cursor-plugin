// Copyright 2026 Ix Infrastructure Inc.

// Guarded automatic graph refresh, shared by the afterFileEdit and stop hooks.
//
// An automatic `ix map` runs only when all of these hold:
//   1. The project dir (from the Cursor hook payload, never the plugin dir or
//      the hook process cwd) is inside a git repo, and that repo's top level is
//      not $HOME.
//   2. This root was not checked within the debounce window. The stamp lives
//      in the per-user state dir, keyed by a hash of the root, and is written
//      before step 3, so an unmapped repo or a down backend is asked at most
//      once per window. Ix holds its own per-workspace map lock, so there is
//      no plugin lock.
//   3. The repo is already mapped: `ix status --format json --root <root>`
//      reports `graphCompleted: true`. An automatic refresh never creates a
//      workspace; any failure, timeout or non-JSON answer means "skip".
// Then it spawns `ix map <root> --silent` detached, cwd = root, with
// IX_AUTO_MAP=1 so Ix skips the automatic map against a remote backend.

import { execFile, spawn } from "node:child_process";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";

import { IX_BIN } from "../lib/config.js";
import { stripHeader } from "../lib/cli.js";
import { childEnv, gitLaunch, ixLaunch } from "../lib/launch.js";
import { ensureStateDir, rootKey } from "./state-dir.js";

const execFileAsync = promisify(execFile);

export const AUTO_MAP_DEBOUNCE_MS = 300_000; // 5 minutes per root
const GIT_TIMEOUT_MS = 2_000;
const STATUS_TIMEOUT_MS = 3_000; // hooks run under a 5 s Cursor timeout

export type AutoMapOutcome =
  | "no-project-dir"
  | "not-git"
  | "home"
  | "debounced"
  | "not-mapped"
  | "spawned";

export interface AutoMapOptions {
  ixBin?: string;
  now?: number;
  debounceMs?: number;
}

async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/** `git -C <dir> rev-parse --show-toplevel`, canonicalised; null when not a repo. */
export async function gitRoot(dir: string): Promise<string | null> {
  try {
    const launch = await gitLaunch(["-C", dir, "rev-parse", "--show-toplevel"]);
    const env = childEnv(launch);
    const { stdout } = await execFileAsync(launch.file, launch.args, {
      ...(env ? { env } : {}),
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    });
    const top = stdout.trim();
    return top ? await canonical(top) : null;
  } catch {
    return null;
  }
}

/** True only when `ix status` says the root's graph is complete. */
export async function isMapped(root: string, ixBin: string): Promise<boolean> {
  try {
    const launch = await ixLaunch(ixBin, ["status", "--format", "json", "--root", root]);
    const env = childEnv(launch);
    const { stdout } = await execFileAsync(launch.file, launch.args, {
      cwd: root,
      ...(env ? { env } : {}),
      timeout: STATUS_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    });
    const parsed = JSON.parse(stripHeader(stdout)) as { graphCompleted?: unknown };
    return parsed.graphCompleted === true;
  } catch {
    return false;
  }
}

async function debounceFile(root: string): Promise<string> {
  return join(await ensureStateDir("auto-map"), `${rootKey(root)}.stamp`);
}

async function lastRequest(root: string): Promise<number> {
  try {
    return parseInt((await readFile(await debounceFile(root), "utf8")).trim(), 10) || 0;
  } catch {
    return 0;
  }
}

/**
 * Requests a guarded background map of the repo containing `projectDir`.
 * Never throws; resolves as soon as the detached child is spawned.
 */
export async function requestAutoMap(
  projectDir: string | undefined,
  opts: AutoMapOptions = {},
): Promise<AutoMapOutcome> {
  if (!projectDir || !isAbsolute(projectDir)) return "no-project-dir";

  const root = await gitRoot(projectDir);
  if (!root) return "not-git";
  if (root === (await canonical(homedir()))) return "home";

  const now = opts.now ?? Date.now();
  const debounceMs = opts.debounceMs ?? AUTO_MAP_DEBOUNCE_MS;
  if (now - (await lastRequest(root)) < debounceMs) return "debounced";

  // Stamp before asking, so an unmapped project or a down backend is asked at
  // most once per window too, not on every edit and stop.
  try {
    await writeFile(await debounceFile(root), String(now), { encoding: "utf8", mode: 0o600 });
  } catch {
    // A missing stamp only means the next request is not debounced.
  }

  const ixBin = opts.ixBin ?? IX_BIN;
  if (!(await isMapped(root, ixBin))) return "not-mapped";

  try {
    const launch = await ixLaunch(ixBin, ["map", root, "--silent"]);
    const child = spawn(launch.file, launch.args, {
      cwd: root,
      env: childEnv(launch, { ...process.env, IX_AUTO_MAP: "1" }),
      detached: true,
      stdio: "ignore",
      // detached on Windows would otherwise open a console window.
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    });
    child.on("error", () => { /* ix vanished between status and map */ });
    child.unref();
  } catch {
    // non-fatal
  }
  return "spawned";
}

// ── Cursor payload helpers ────────────────────────────────────────────────────

/** Workspace roots from the payload, falling back to CURSOR_PROJECT_DIR. */
export function projectDirs(workspaceRoots: unknown): string[] {
  const roots = Array.isArray(workspaceRoots)
    ? workspaceRoots.filter((r): r is string => typeof r === "string" && isAbsolute(r))
    : [];
  if (roots.length > 0) return [...new Set(roots)];
  const envDir = process.env["CURSOR_PROJECT_DIR"];
  return envDir && isAbsolute(envDir) ? [envDir] : [];
}

/** The workspace root that contains `filePath`, if any. */
export function rootContaining(filePath: string, dirs: string[]): string | undefined {
  if (!isAbsolute(filePath)) return undefined;
  return dirs.find((dir) => {
    const rel = relative(dir, filePath);
    return rel !== "" && rel.split(sep)[0] !== ".." && !isAbsolute(rel);
  });
}
