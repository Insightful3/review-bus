// Where Codex's own program lives, so a Linux reviewer's read profile can include it. On Linux,
// `codex exec` and `codex sandbox` start Codex's native program again inside bwrap; when that
// program is under the home folder (npm under nvm, say), a profile that closes the home folder
// closes it too, and nothing in the sandbox can start. macOS (Seatbelt) does not restart it.
import { accessSync, closeSync, constants, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/** The profile without Codex's program folder: the round folder and the system paths tools need. */
export const CODEX_BASE_FILESYSTEM = '":root"="deny", ":minimal"="read", ":slash_tmp"="deny", ":tmpdir"="deny", ":workspace_roots"={"."="read"}';

/**
 * What a folder of Codex's own may hold: the entries of Codex's release bundle by name, folders as
 * folders and files as files. Anything else (a codex-backup folder, a config file) keeps it closed.
 */
const BUNDLE_DIRS = new Set(["bin", "codex-resources", "codex-path", "voice"]);
const BUNDLE_FILES = /^(codex|codex-code-mode-host|(LICENSE|README|NOTICE)(\.md|\.txt)?)$/;
/** bin/ holds Codex's programs only. */
const BIN_FILES = /^codex(-code-mode-host)?$/;

/** The first entry of a native bundle folder that is not Codex's own, or null. */
function strangerIn(folder: string): string | null {
  for (const e of readdirSync(folder, { withFileTypes: true })) {
    const own = e.isDirectory() ? BUNDLE_DIRS.has(e.name) : e.isFile() && BUNDLE_FILES.test(e.name);
    if (!own) return path.join(folder, e.name);
  }
  const bin = path.join(folder, "bin");
  if (existsSync(bin)) {
    for (const e of readdirSync(bin, { withFileTypes: true })) if (!(e.isFile() && BIN_FILES.test(e.name))) return path.join(bin, e.name);
  }
  return null;
}

/** Codex's own names for its native programs, as its npm wrapper (bin/codex.js) has them. */
const TARGETS: Record<string, string> = {
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "android-x64": "x86_64-unknown-linux-musl",
  "android-arm64": "aarch64-unknown-linux-musl",
};
const PACKAGES: Record<string, string> = {
  "x86_64-unknown-linux-musl": "@openai/codex-linux-x64",
  "aarch64-unknown-linux-musl": "@openai/codex-linux-arm64",
};

export interface CodexProfile {
  /** The value for `codex -c`. */
  profile: string;
  /** The folder of Codex's program added as readable; null when none was added. */
  program_folder: string | null;
  /** Why no folder was added on Linux (shown when the reviewer fails); null otherwise. */
  problem: string | null;
}

export interface Platform {
  platform: NodeJS.Platform;
  arch: string;
  /** The PATH the reviewer command is looked up in. */
  path: string;
}

const here = (): Platform => ({ platform: process.platform, arch: process.arch, path: process.env.PATH ?? "" });

const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};
const isProgram = (p: string) => {
  try {
    accessSync(p, constants.X_OK);
    return isFile(p);
  } catch {
    return false;
  }
};

/**
 * The command as spawn finds it: a path as given, a bare name in the first PATH folder where it is
 * an executable file. Relative PATH folders are skipped: spawn would look in the reviewer's working
 * folder, which holds the work under review, and nothing there may widen the profile.
 */
/** Searched when PATH has no absolute folder at all: an empty PATH would search the current folder. */
const SYSTEM_PATH = ["/usr/local/bin", "/usr/bin", "/bin"].join(path.delimiter);

/** PATH with only its absolute folders: what a Codex reviewer, and Codex's npm wrapper looking for node, may search. */
export function absolutePath(searchPath: string): string {
  return searchPath.split(path.delimiter).filter((d) => path.isAbsolute(d)).join(path.delimiter) || SYSTEM_PATH;
}

export function locate(command: string, searchPath: string): string | null {
  // A relative path would be looked up from the current folder: the config resolves its own (config.ts).
  if (command.includes("/")) return path.isAbsolute(command) && isProgram(command) ? command : null;
  for (const dir of searchPath.split(path.delimiter)) {
    if (path.isAbsolute(dir) && isProgram(path.join(dir, command))) return path.join(dir, command);
  }
  return null;
}

function startsWithScript(file: string): boolean {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(2);
    return readSync(fd, head, 0, 2, 0) === 2 && head.toString() === "#!";
  } finally {
    closeSync(fd);
  }
}

/**
 * The folder holding Codex's native program and the helpers it starts (bin/codex, codex-resources,
 * codex-path): vendor/<target> of the platform package for an npm install, found the way Codex's
 * own wrapper finds it; for a native program, the folder of its own that holds it and its helpers.
 * Nothing above that folder: the rest of the home folder stays closed. Never throws.
 */
export function codexProgramFolder(command: string, at: Platform = here()): { folder: string | null; problem: string | null } {
  try {
    return findProgramFolder(command, at);
  } catch (err) {
    // A file that cannot be read, or one that went away during an upgrade: no folder, and why.
    return { folder: null, problem: `Codex's program could not be inspected (${(err as NodeJS.ErrnoException).code ?? "error"})` };
  }
}

function findProgramFolder(command: string, at: Platform): { folder: string | null; problem: string | null } {
  const target = TARGETS[`${at.platform}-${at.arch}`];
  if (!target) return { folder: null, problem: `no Codex program is known for ${at.platform} ${at.arch}` };
  const found = locate(command, at.path);
  if (!found) return { folder: null, problem: `"${command}" was not found on PATH` };
  let real: string;
  try {
    real = realpathSync(found);
  } catch {
    return { folder: null, problem: `"${found}" could not be resolved` };
  }
  if (!startsWithScript(real)) {
    // The native program itself. Its folder is opened only when it is Codex's own (its helpers,
    // codex-resources, sit there or above bin/): a program in ~/ or ~/bin would open everything next to it.
    const dir = path.dirname(real);
    const above = path.dirname(dir);
    const folder = path.basename(dir) === "bin" && existsSync(path.join(above, "codex-resources")) ? above : existsSync(path.join(dir, "codex-resources")) ? dir : null;
    if (!folder) return { folder: null, problem: `${real} is not in a folder of Codex's own (no codex-resources next to it), so its folder is not opened to reviewers` };
    // Unpacked into the home folder or a folder of other things: that folder must not open.
    const stranger = strangerIn(folder);
    if (stranger) return { folder: null, problem: `the folder of ${real} also holds ${stranger}, so it is not opened to reviewers; move Codex into a folder of its own` };
    return { folder, problem: null };
  }
  // npm's wrapper, <package>/bin/codex.js: the platform package is resolved from the wrapper's package.
  const pkgRoot = path.dirname(path.dirname(real));
  const candidates: string[] = [];
  try {
    candidates.push(path.join(path.dirname(createRequire(path.join(pkgRoot, "package.json")).resolve(`${PACKAGES[target]}/package.json`)), "vendor", target));
  } catch {
    // Not installed as a separate package: some installs keep vendor/ in the main package.
  }
  candidates.push(path.join(pkgRoot, "vendor", target));
  for (const c of candidates) {
    if (!isFile(path.join(c, "bin", "codex"))) continue;
    // The folder must really be the package's vendor/<target>, not a link to somewhere else.
    const real = realpathSync(c);
    // Built from the package folder, so a link at vendor/ itself is caught as well as one at <target>.
    if (real !== path.join(realpathSync(path.dirname(path.dirname(c))), "vendor", target)) {
      return { folder: null, problem: `${c} is a link to ${real}, so it is not opened to reviewers` };
    }
    return { folder: real, problem: null };
  }
  return { folder: null, problem: `Codex's program (${PACKAGES[target]}, vendor/${target}/bin/codex) was not found next to ${real}` };
}

/** A TOML string: JSON escapes are valid TOML escapes. */
const tomlString = (s: string) => JSON.stringify(s);

/**
 * The read-only permission profile for a Codex reviewer. On Linux it also opens Codex's own program
 * folder for reading, or the sandbox cannot start anything (see the top of this file).
 */
export function codexReadProfile(command: string, at: Platform = here()): CodexProfile {
  const build = (extra: string) => `permissions.review-bus.filesystem={${CODEX_BASE_FILESYSTEM}${extra}}`;
  if (at.platform !== "linux" && at.platform !== "android") return { profile: build(""), program_folder: null, problem: null };
  const { folder, problem } = codexProgramFolder(command, at);
  // A name with a control character cannot be written safely: no folder is better than a wrong profile.
  if (!folder || /[\p{Cc}]/u.test(folder)) return { profile: build(""), program_folder: null, problem: problem ?? "the folder's name has control characters" };
  return { profile: build(`, ${tomlString(folder)}="read"`), program_folder: folder, problem: null };
}
