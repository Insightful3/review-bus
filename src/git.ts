// Git snapshots (SPEC 3). Never writes to the author's repo: patches come from `git diff`, and the
// reviewers' copy is `git archive <base>` plus the patch, inside the review folder.
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { expandHome, type HiddenRule } from "./config.js";
import { envWithoutGit } from "./env.js";
import { filterProject, hiddenIn, hiddenNow, isHiddenFile, isUnder, refuseHiddenFiles, type Copied, type Filtered, type HiddenRecord } from "./hidden.js";
import { LOCKFILE, lockFormat, MAX_LOCK_BYTES, type LockChange, type LockContent, type LockRecord } from "./lockfiles.js";

export const GitSpec = z.object({
  repo: z.string().describe("Path to the git repository"),
  mode: z
    .enum(["uncommitted", "base", "commit", "all"])
    .describe("uncommitted: working tree vs HEAD; base: branch vs base; commit: one commit; all: the whole project at HEAD"),
  base: z.string().optional().describe("For mode base: the base branch (default origin/HEAD, then main, then master)"),
  commit: z.string().optional().describe("For mode commit: the commit to review (default HEAD)"),
});
export type GitSpec = z.infer<typeof GitSpec>;

/** The git change is empty (for example everything is already pushed). */
export class NoChangesError extends Error {}

export interface ChangedFile {
  /** As git stores it (from NUL-separated output, never git's quoted spelling). */
  path: string;
  status: string; // A, M, D, R100, C75..., from --raw; untracked files are A
  /** For a rename or copy: the path before (v0.6 step 0). */
  old_path?: string;
  /** A submodule pointer on either side (mode 160000): the code it brings in is not in the patch. */
  submodule?: true;
  /** The name is not valid UTF-8; path holds it with \\xNN escapes. */
  undecodable?: true;
  /** git changed the file's mode, as "100644 -> 100755" (not for a file added or deleted). */
  mode_change?: string;
}

/** How much of the change the prompt showed, per file (v0.6 step 0). */
export interface Coverage {
  /** Files whose diff was left out of the prompt, and why. */
  left_out: { path: string; reason: "lockfile" | "binary" }[];
  /** Files whose diff was cut, wholly or in part, by the prompt's size limit. */
  cut: string[];
}

export interface GitInfo {
  repo_root: string;
  mode: GitSpec["mode"];
  base_ref: string | null;
  base_sha: string;
  /** The commit whose change is reviewed: HEAD, or in mode commit the commit given (before 0.6: always HEAD). */
  head_sha: string;
  /** The repository's remote (origin, else the first one), without a user or password; null without one. */
  remote_url?: string | null;
  branch: string | null;
  patch_file: string; // relative to review dir
  tree_dir: string; // relative to review dir
  files: ChangedFile[];
  insertions: number;
  deletions: number;
  notes: string[];
  /** Submodule pointers after the change (path, commit), from git's own index or tree. */
  gitlinks?: { path: string; sha: string }[];
  /** The changed files when the prompt shows nothing of the change: every diff left out, no lock file summary. */
  only_left_out?: string[];
  /** What the prompt showed of each file (v0.6 step 0); absent in reviews made before it. */
  coverage?: Coverage;
  /** Set when hidden_paths in the config applies to this repository: what was left out for every reviewer. */
  hidden?: HiddenRecord;
  /** Each changed lock file: summary status, completeness and marks, computed before any display limit (v0.6 step 0). */
  locks?: LockRecord[];
}


const EMPTY_TREE_ID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const EMPTY_TREE = EMPTY_TREE_ID;

/**
 * Every git call runs hardened against the reviewed repo's own configuration, which can name
 * commands to run: attributes come from the empty tree (so no clean/smudge filters, diff drivers
 * or export rules apply) and fsmonitor is off. Checked on git 2.54: with these, a repo whose config
 * names a clean filter, a smudge filter and an fsmonitor command runs none of them during
 * diff, status, read-tree and checkout-index.
 */
const HARDEN = [
  "--no-optional-locks", // never refresh (rewrite) the author's index while inspecting it
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "protocol.allow=never",
];
const hardened = (cwd: string, args: string[]) => [...HARDEN, `--attr-source=${EMPTY_TREE_ID}`, "-C", cwd, ...args];
/** Diffs that get replayed with git apply: standard a/ b/ prefixes whatever the user's diff settings. */
const PATCH = ["diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/", "--ignore-submodules=none", "--submodule=short"];

/**
 * --attr-source replaces the repo's .gitattributes, but git still reads .git/info/attributes, and
 * a filter switched on there would run its command. Such repos are refused rather than half handled.
 */
function refuseInfoAttributes(root: string): void {
  // Grafts rewrite a commit's parents for this clone only (replacement objects are off, see NO_FETCH_ENV).
  const grafts = gitBuf(root, ["rev-parse", "--path-format=absolute", "--git-path", "info/grafts"]).toString().trim();
  if (existsSync(grafts)) throw new Error(`${grafts} rewrites commit history for this clone only. Remove it or review a clean clone.`);
  const file = gitBuf(root, ["rev-parse", "--path-format=absolute", "--git-path", "info/attributes"]).toString().trim();
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return; // none
  }
  if (/(^|\s)filter(=|\s|$)/m.test(text)) {
    throw new Error(`${file} switches on a git filter, which would run a command during the snapshot. Remove that line or review a clean clone.`);
  }
}
// No network and no writes into .git: a partial clone must not fetch missing objects (that contacts
// a remote and can run a configured transport command). A missing object is an error instead.
// GIT_NO_REPLACE_OBJECTS: a clone's replacement objects (git replace) would let a commit id stand
// for another tree; every snapshot and gate reads the real objects.
const NO_FETCH_ENV = { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" };
export const runGit = (cwd: string, args: string[], extra: { maxBuffer?: number; env?: NodeJS.ProcessEnv; input?: Buffer } = {}) =>
  spawnSync("git", hardened(cwd, args), { maxBuffer: extra.maxBuffer, input: extra.input, env: { ...envWithoutGit(), ...NO_FETCH_ENV, ...extra.env } });

/** Runs git and returns raw bytes: patches must not be decoded (a non-UTF-8 file would change). */
export function gitBuf(cwd: string, args: string[], opts: { okCodes?: number[]; env?: NodeJS.ProcessEnv; input?: Buffer } = {}): Buffer {
  const r = runGit(cwd, args, { maxBuffer: 512 * 1024 * 1024, env: opts.env, input: opts.input });
  if (r.error) throw new Error(`git not available: ${r.error.message}`);
  if (!(opts.okCodes ?? [0]).includes(r.status ?? -1)) {
    throw new Error(`git ${args[0]} failed: ${r.stderr.toString().trim().split("\n").slice(-3).join(" | ")}`);
  }
  return r.stdout;
}

function git(cwd: string, args: string[], opts: { okCodes?: number[]; env?: NodeJS.ProcessEnv } = {}): string {
  return gitBuf(cwd, args, opts).toString();
}

const tryRev = (root: string, ref: string) => {
  const r = runGit(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  return r.status === 0 ? r.stdout.toString().trim() : null;
};

function defaultBase(root: string): string {
  const head = runGit(root, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
  const candidates = [head.status === 0 ? head.stdout.toString().trim() : null, "origin/main", "main", "origin/master", "master"];
  for (const c of candidates) if (c && tryRev(root, c)) return c;
  throw new Error("Could not find a base branch (tried origin/HEAD, origin/main, main, origin/master, master). Pass git.base.");
}

/**
 * The changed files from `git diff --raw -z`: NUL-separated, so every path arrives as git stores it,
 * with both paths of a rename and the modes that show a submodule pointer.
 */
export function parseRaw(out: Buffer): ChangedFile[] {
  const fields = splitNul(out);
  const files: ChangedFile[] = [];
  for (let i = 0; i < fields.length; ) {
    const meta = fields[i++];
    if (!meta.startsWith(":")) continue;
    const [srcMode, dstMode, , , status] = meta.slice(1).split(" ");
    const first = fields[i++];
    const second = /^[RC]/.test(status) ? fields[i++] : undefined;
    files.push({
      status,
      path: second ?? first,
      ...(second !== undefined ? { old_path: first } : {}),
      ...(fields.bad.has(first) || (second !== undefined && fields.bad.has(second)) ? { undecodable: true as const } : {}),
      ...(srcMode === "160000" || dstMode === "160000" ? { submodule: true as const } : {}),
      ...(srcMode !== dstMode && srcMode !== "000000" && dstMode !== "000000" ? { mode_change: `${srcMode} -> ${dstMode}` } : {}),
    });
  }
  return files;
}
// --ignore-submodules=none: a user's diff.ignoreSubmodules setting must not hide a changed pointer.
/**
 * NUL-separated names, each decoded as strict UTF-8. A name that is not valid UTF-8 is kept with
 * escapes (\\xNN) and listed in bad: decoding it loosely could make two files look like one.
 */
export function splitNul(out: Buffer): string[] & { bad: Set<string> } {
  // ignoreBOM: a name may start with U+FEFF, and that character is part of the name.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const bad = new Set<string>();
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i <= out.length; i++) {
    if (i < out.length && out[i] !== 0) continue;
    const bytes = out.subarray(start, i);
    try {
      parts.push(decoder.decode(bytes));
    } catch {
      const escaped = [...bytes].map((b) => (b >= 0x20 && b < 0x7f && b !== 0x5c ? String.fromCharCode(b) : `\\x${b.toString(16).padStart(2, "0")}`)).join("");
      bad.add(escaped);
      parts.push(escaped);
    }
    start = i + 1;
  }
  return Object.assign(parts, { bad });
}

export const RAW = ["diff", "--raw", "-z", "-M", "--abbrev=64", "--no-color", "--no-ext-diff", "--no-relative", "--ignore-submodules=none"];

/** A remote address with no user, password, query or fragment, in URL form or in scp form (user@host:path). */
export function plainRemote(url: string): string | null {
  // git's <transport>::<address> form: clean the address inside it.
  const helper = url.trim().match(/^([a-z0-9][a-z0-9+.-]*)::(.+)$/is);
  if (helper) {
    const inner = plainRemote(helper[2]);
    return inner === null ? null : `${helper[1]}::${inner}`;
  }
  const plain = url
    .trim()
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1")
    .replace(/^[^/@:]+@(?=[^/:]+:)/, "")
    .replace(/[?#].*$/s, "");
  return plain || null;
}

/**
 * One identity for the forms of one repository's address: https://host/team/repo(.git),
 * ssh://git@host:22/team/repo and git@host:team/repo all become host/team/repo. The host is lower
 * case; the path keeps its case.
 */
export function repoIdentity(url: string | null | undefined): string {
  const plain = url ? plainRemote(url) : null;
  if (!plain) return "";
  const bare = plain.replace(/^[a-z0-9][a-z0-9+.-]*::/i, "");
  // A transport's own default port says nothing; any other port is another service.
  const DEFAULT_PORT: Record<string, string> = { https: "443", http: "80", ssh: "22", git: "9418", "git+ssh": "22", "ssh+git": "22" };
  const asUrl = bare.match(/^([a-z][a-z0-9+.-]*):\/\/([^/:]+)(?::(\d+))?\/(.*)$/i);
  const scp = asUrl ? null : bare.match(/^([^/:]+):(?!\/\/)(.*)$/);
  let host = "";
  let p = bare;
  if (asUrl) {
    const port = asUrl[3] && asUrl[3] !== DEFAULT_PORT[asUrl[1].toLowerCase()] ? `:${asUrl[3]}` : "";
    host = `${asUrl[2].toLowerCase()}${port}`;
    p = asUrl[4];
  } else if (scp) {
    host = scp[1].toLowerCase();
    p = scp[2];
  }
  return `${host}/${p.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "")}`;
}
/** The remote's address without a user or password (https://user:token@host/x becomes https://host/x). */
function remoteUrl(root: string): string | null {
  const names = runGit(root, ["remote"]).stdout.toString().split("\n").filter(Boolean);
  const name = names.includes("origin") ? "origin" : names[0];
  if (!name) return null;
  const r = runGit(root, ["remote", "get-url", name]);
  if (r.status !== 0) return null;
  const url = r.stdout.toString().trim();
  return plainRemote(url);
}

/** Added and removed lines inside hunks only: a changed line may itself start with ++ or --. */
export function countLines(patch: string): { insertions: number; deletions: number } {
  let insertions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith("+")) insertions++;
    else if (inHunk && line.startsWith("-")) deletions++;
  }
  return { insertions, deletions };
}

const TOO_LARGE = { other: "the file is too large" };

/** A lock file of the base commit; null when the base has none at that path. */
function lockBefore(root: string, baseSha: string, file: string): LockContent {
  for (const e of git(root, ["--literal-pathspecs", "ls-tree", "-z", "-l", "--full-tree", baseSha, "--", file]).split("\0")) {
    const [meta, name] = [e.slice(0, e.indexOf("\t")).split(/ +/), e.slice(e.indexOf("\t") + 1)];
    if (name !== file) continue;
    if (!/^100/.test(meta[0])) return { other: "it was not a regular file" };
    return Number(meta[3]) > MAX_LOCK_BYTES ? TOO_LARGE : git(root, ["cat-file", "blob", meta[2]]);
  }
  return null;
}

/**
 * The same file after the change, from the reviewers' copy. No symbolic link is followed, at the
 * file or at any folder above it: it could lead out of the review folder.
 */
function lockAfter(treeAbs: string, file: string): LockContent {
  let abs = treeAbs;
  const parts = file.split("/");
  for (const [i, part] of parts.entries()) {
    abs = path.join(abs, part);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st) return null;
    if (i < parts.length - 1 ? !st.isDirectory() : !st.isFile()) return { other: "it is not a regular file" };
    if (i === parts.length - 1 && st.size > MAX_LOCK_BYTES) return TOO_LARGE;
  }
  return readFileSync(abs, "utf8");
}

/** Every changed lock file, whole, before and after, from the changed files (untracked ones included). */
function lockChanges(root: string, baseSha: string, treeAbs: string, files: ChangedFile[], untracked: string[]): LockChange[] {
  const from = new Map<string, string>(); // path after the change -> path to compare it with
  // Files that exist after the change. At a deleted path something else may stand, so it is not looked at.
  const present = new Set(untracked);
  const modes = new Set(files.filter((f) => f.mode_change).map((f) => f.path));
  for (const f of files) {
    const old = f.old_path ?? f.path;
    const now = f.path;
    const moved = now !== old && f.status.startsWith("R");
    const comparable = moved && LOCKFILE.test(old) && lockFormat(old) === lockFormat(now);
    if (LOCKFILE.test(now)) from.set(now, comparable ? old : now);
    if (f.status !== "D") present.add(now);
    // Renamed to something that is not the same kind of lock file: the old one is gone.
    if (moved && LOCKFILE.test(old) && !(comparable && LOCKFILE.test(now))) from.set(old, old);
  }
  for (const f of untracked) if (LOCKFILE.test(f) && !from.has(f)) from.set(f, f);
  return [...from].map(([now, old]) => ({
    path: now,
    ...(old !== now ? { old_path: old } : {}),
    ...(modes.has(now) ? { mode_changed: true } : {}),
    // Read when the summary gets to the file, so files past its limit are never loaded.
    before: () => lockBefore(root, baseSha, old),
    after: () => (present.has(now) ? lockAfter(treeAbs, now) : null),
  }));
}

/**
 * Records the change as base SHA + patch and builds the reviewers' copy at r<n>/tree.
 * Returns the info, the patch text and a hash that identifies this exact change.
 */
/**
 * A pull request as the gate sees it, computed in the local clone from what CI passed: the merge
 * base of target and head, the commits between them, and the hash of the patch exactly as a review
 * in mode base would have stored it (same git options). Never fetches.
 */
export function pullRequestRange(repo: string, targetCommit: string, head: string): { base_sha: string; head_sha: string; commits: string[]; patch_sha256: string } {
  // Both are commits CI read from the pull request: the clone's own branch names are not trusted.
  for (const c of [targetCommit, head]) if (!FULL_COMMIT.test(c)) throw new Error(`${c} is not a full commit id.`);
  const root = git(repo, ["rev-parse", "--show-toplevel"]).trim();
  refuseInfoAttributes(root);
  // A shallow clone's history ends early: commits of the pull request could be missing from it.
  if (git(root, ["rev-parse", "--is-shallow-repository"]).trim() === "true") throw new Error(`the clone at ${root} is shallow; fetch its full history (git fetch --unshallow).`);
  const headSha = tryRev(root, head);
  if (!headSha) throw new Error(`Head ${head} is not in the clone at ${root}; fetch it first.`);
  const targetSha = tryRev(root, targetCommit);
  if (!targetSha) throw new Error(`The target commit ${targetCommit} is not in the clone at ${root}; fetch it first.`);
  const baseSha = git(root, ["merge-base", targetSha, headSha]).trim();
  const commits = git(root, ["rev-list", `${baseSha}..${headSha}`]).split("\n").filter(Boolean);
  const patch = gitBuf(root, [...PATCH, baseSha, headSha]);
  return { base_sha: baseSha, head_sha: headSha, commits, patch_sha256: createHash("sha256").update(patch).digest("hex") };
}

/** A full commit id: exactly 40 (SHA-1) or 64 (SHA-256) lowercase hex characters. */
export const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Whether ancestor is head or one of its ancestors, in the clone (both full commit ids). */
export function containsCommit(repo: string, head: string, ancestor: string): boolean {
  if (head === ancestor) return true;
  const r = runGit(repo, ["merge-base", "--is-ancestor", ancestor, head]);
  return r.status === 0;
}

type WorkerReply = { ok: true; result: unknown } | { ok: false; noChanges: boolean; message: string };
export type WorkerTask = { task: "snapshot"; spec: GitSpec; reviewDir: string; round: number; hidden: HiddenRule[] } | { task: "refuse-hidden"; files: string[]; hidden: HiddenRule[]; copies: Copied[] };

/** Runs git work in a worker thread (git-worker.ts), so the event loop keeps serving meanwhile. */
function inWorker<T>(workerData: WorkerTask): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./git-worker.js", import.meta.url), { workerData });
    let settled = false;
    worker.once("message", (m: WorkerReply) => {
      settled = true;
      if (m.ok) resolve(m.result as T);
      else reject(m.noChanges ? new NoChangesError(m.message) : new Error(m.message));
    });
    worker.once("error", (err) => {
      settled = true;
      reject(err);
    });
    worker.once("exit", (code) => {
      if (!settled) reject(new Error(`the git snapshot stopped unexpectedly (exit ${code})`));
    });
  });
}

export const snapshotGitAsync = (spec: GitSpec, reviewDir: string, round: number, hidden: HiddenRule[] = []) =>
  inWorker<{ info: GitInfo; sha256: string }>({ task: "snapshot", spec, reviewDir, round, hidden });

/** Throws when a file that would go to reviewers is a hidden one (refuseHiddenFiles). */
export async function refuseHiddenAsync(files: string[], hidden: HiddenRule[], copies: Copied[] = []): Promise<void> {
  if (hidden.length && (files.length || copies.length)) await inWorker<null>({ task: "refuse-hidden", files, hidden, copies });
}

export function snapshotGit(spec: GitSpec, reviewDir: string, round: number, hidden: HiddenRule[] = []): { info: GitInfo; patch: string; sha256: string; locks: LockChange[] } {
  const repo = path.resolve(expandHome(spec.repo));
  const root = git(repo, ["rev-parse", "--show-toplevel"]).trim();
  refuseInfoAttributes(root);
  const headSha = git(root, ["rev-parse", "HEAD"]).trim();
  const branchOut = runGit(root, ["symbolic-ref", "-q", "--short", "HEAD"]);
  const branch = branchOut.status === 0 ? branchOut.stdout.toString().trim() : null;
  const notes: string[] = [];
  let baseRef: string | null = null;
  let baseSha: string;
  let range: string[]; // the trees to compare; one: with the working tree
  let untracked: string[] = [];
  let reviewed = headSha; // head_sha: the commit whose change is reviewed

  if (spec.mode === "uncommitted") {
    baseSha = headSha;
    baseRef = "HEAD";
    range = [headSha];
    const names = splitNul(gitBuf(root, ["ls-files", "--others", "--exclude-standard", "-z"]));
    // Such a file cannot be passed to git by name without changing it: refuse rather than miss it.
    if (names.bad.size) throw new Error(`A new file's name is not valid UTF-8 (${[...names.bad][0]}); rename it or add it to .gitignore before a review.`);
    untracked = names.filter(Boolean);
  } else if (spec.mode === "base") {
    baseRef = spec.base ?? defaultBase(root);
    const baseTip = tryRev(root, baseRef);
    if (!baseTip) throw new Error(`Base "${baseRef}" not found in ${root}.`);
    baseSha = git(root, ["merge-base", baseTip, headSha]).trim();
    range = [baseSha, headSha];
    const commits = git(root, ["rev-list", "--count", `${baseSha}..${headSha}`]).trim();
    notes.push(`${commits} commit(s) on ${branch ?? "HEAD"} since ${baseRef}.`);
    if (git(root, ["status", "--porcelain"]).trim()) notes.push("The working tree has uncommitted changes; they are not part of this review (mode base reviews commits).");
  } else if (spec.mode === "all") {
    // The whole project at HEAD, as if every file were new (committed files only).
    baseSha = EMPTY_TREE;
    baseRef = null;
    range = [EMPTY_TREE, headSha];
    if (git(root, ["status", "--porcelain"]).trim()) notes.push("The working tree has uncommitted changes; they are not part of this review (mode all reviews HEAD).");
  } else {
    const commitSha = tryRev(root, spec.commit ?? "HEAD");
    if (!commitSha) throw new Error(`Commit "${spec.commit}" not found in ${root}.`);
    baseSha = tryRev(root, `${commitSha}^`) ?? EMPTY_TREE;
    baseRef = `${commitSha.slice(0, 12)}^`;
    range = [baseSha, commitSha];
    reviewed = commitSha; // the commit given, not whatever is checked out
  }
  const rdir = path.join(reviewDir, `r${round}`);
  mkdirSync(rdir, { recursive: true });
  // Paths the owner hides from reviewers: from here on git works on a project without them, so they
  // are in neither the patch, the copy, the file list, the lock files nor the submodules.
  let without: Filtered | null = null;
  if (hidden.length) {
    refuseHiddenFiles([root], hidden);
    const found = hiddenIn(root, hidden, range.filter((r) => r !== EMPTY_TREE));
    if (found.paths.length) without = filterProject(root, found, range, EMPTY_TREE, untracked, rdir);
  }
  try {
    const env = without?.env;
    if (without) {
      range = without.range;
      untracked = untracked.filter((f) => !without!.drop(f));
    }
    let patch = gitBuf(root, [...PATCH, ...range], { env });
    const files = parseRaw(gitBuf(root, [...RAW, ...range], { env }));
    for (const f of untracked) {
      // Untracked files, as "new file" patches, without touching the index.
      patch = Buffer.concat([patch, gitBuf(root, [...PATCH, "--no-index", "--", "/dev/null", f], { okCodes: [0, 1] })]);
      // A submodule cannot be untracked; a symbolic link or plain file is a new file.
      files.push({ path: f, status: "A" });
    }
    // Every submodule pointer after the change, unchanged ones included (a .gitmodules edit still
    // needs them): from the index for uncommitted work, else from the reviewed commit's tree.
    const gitlinks = (range.length > 1 ? git(root, ["ls-tree", "-r", "-z", "--full-tree", range[1]], { env }) : git(root, ["ls-files", "-s", "-z"], { env }))
      .split("\0")
      .filter((e) => e.startsWith("160000 "))
      .map((e) => {
        const [meta, p] = [e.slice(0, e.indexOf("\t")), e.slice(e.indexOf("\t") + 1)];
        const sha = meta.split(" ").find((x) => /^[0-9a-f]{40,64}$/.test(x))!;
        return { path: p, sha };
      });
    if (!patch.toString("latin1").trim()) {
      if (without?.record.changed) throw new Error(`Every changed file in ${root} is kept from reviewers by hidden_paths in the config, so there is nothing to review. Nothing was sent.`);
      throw new NoChangesError(`No changes to review in ${root} (mode ${spec.mode}${baseRef ? ` vs ${baseRef}` : ""}).`);
    }
    if (without) notes.push(...hiddenNote(without.record));

    const patchFile = `r${round}/change.patch`;
    writeFileSync(path.join(reviewDir, patchFile), patch);

    // Reviewers' copy: every tracked file of the base, then the patch applied. Built with a temporary
    // index outside the repo (read-tree + checkout-index), not git archive, which drops files marked
    // export-ignore and rewrites export-subst. Nothing is written to the author's repo.
    const treeDir = `r${round}/tree`;
    const treeAbs = path.join(reviewDir, treeDir);
    mkdirSync(treeAbs, { recursive: true });
    if (baseSha !== EMPTY_TREE) {
      const baseEnv = { ...env, GIT_INDEX_FILE: path.join(rdir, ".base-index") };
      try {
        gitBuf(root, ["read-tree", range[0]], { env: baseEnv });
        gitBuf(root, ["checkout-index", "--all", "--force", `--prefix=${treeAbs}/`], { env: baseEnv });
      } finally {
        rmSync(baseEnv.GIT_INDEX_FILE, { force: true });
      }
    }
    // GIT_CEILING_DIRECTORIES stops git from treating a parent folder of the review dir as the repo.
    const apply = spawnSync("git", ["apply", "--binary", "--whitespace=nowarn", path.join(reviewDir, patchFile)], {
      cwd: treeAbs,
      env: { ...envWithoutGit(), GIT_CEILING_DIRECTORIES: path.dirname(treeAbs) },
    });
    if (apply.status !== 0) throw new Error(`Could not apply the change to the base copy: ${apply.stderr.toString().trim()}`);

    without?.check(treeAbs, files.flatMap((f) => [f.path, f.old_path ?? f.path]));

    // Mode all shows every file as new, so there is nothing to compare a lock file with.
    const locks =
      spec.mode === "all"
        ? []
        : lockChanges(root, baseSha, treeAbs, files, untracked);

    const sha256 = createHash("sha256").update(baseSha).update(patch).digest("hex");
    // Decoded only for the prompt and counts; the stored patch and the tree keep the exact bytes.
    const text = patch.toString("utf8");
    return {
      info: { repo_root: root, mode: spec.mode, base_ref: baseRef, base_sha: baseSha, head_sha: reviewed, remote_url: remoteUrl(root), branch, patch_file: patchFile, tree_dir: treeDir, files, ...countLines(text), notes, gitlinks, ...(without ? { hidden: without.record } : {}) },
      patch: text,
      sha256,
      locks,
    };
  } finally {
    without?.release();
  }
}

/** What reviewers are told about files they do not get: how many changed, never which. */
function hiddenNote(h: HiddenRecord): string[] {
  if (!h.files) return [];
  const missing = "A file that others refer to but that is not in tree/ may be one of them: that alone is not a finding.";
  return h.changed
    ? [`The project's owner keeps some files from reviewers. ${h.changed} changed file(s) are among them and are left out everywhere here, so this review does not cover them: say so in summary. ${missing}`]
    : [`The project's owner keeps some files from reviewers; none of them changed. ${missing}`];
}

/** For rb hidden: which files of a repository no reviewer gets, by the committed files and the working tree as they are now. */
export function hiddenReport(repo: string, hidden: HiddenRule[]): string {
  if (!hidden.length) return "The config has no hidden_paths: reviewers get every file git tracks, and new files it does not ignore.";
  const root = git(repo, ["rev-parse", "--show-toplevel"]).trim();
  refuseInfoAttributes(root);
  if (isHiddenFile(root, hidden)) return `${root} lies under a hidden path of another repository: none of it can be reviewed.`;
  const found = hiddenIn(root, hidden);
  const { paths } = found;
  if (!paths.length) return `No entry of hidden_paths is about ${root}: reviewers get every file git tracks, and new files it does not ignore.`;
  const untracked = splitNul(gitBuf(root, ["ls-files", "--others", "--exclude-standard", "-z"])).filter(Boolean);
  const { files, others, record } = hiddenNow(root, found, untracked);
  return [
    `Kept from every reviewer in ${root}:`,
    ...paths.map((p) => `  ${p}: ${record.unmatched.includes(p) ? "MATCHES NO FILE (check the spelling)" : `${files.filter((f) => isUnder(f, [p])).length} file(s)`}`),
    ...(others.length ? [`Also left out, because they have the content of a hidden file or were moved from or to one:`, ...others.map((f) => `  ${JSON.stringify(f)}`)] : []),
  ].join("\n");
}
