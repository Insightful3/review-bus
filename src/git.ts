// Git snapshots (SPEC 3). Never writes to the author's repo: patches come from `git diff`, and the
// reviewers' copy is `git archive <base>` plus the patch, inside the review folder.
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { expandHome } from "./config.js";
import { envWithoutGit } from "./env.js";
import { LOCKFILE, lockFormat, MAX_LOCK_BYTES, type LockChange, type LockContent } from "./lockfiles.js";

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
  path: string;
  status: string; // A, M, D, R..., from --name-status; untracked files are A
}

export interface GitInfo {
  repo_root: string;
  mode: GitSpec["mode"];
  base_ref: string | null;
  base_sha: string;
  head_sha: string;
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
}


const EMPTY_TREE_ID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const EMPTY_TREE = EMPTY_TREE_ID;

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
const PATCH = ["diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/"];

/**
 * --attr-source replaces the repo's .gitattributes, but git still reads .git/info/attributes, and
 * a filter switched on there would run its command. Such repos are refused rather than half handled.
 */
function refuseInfoAttributes(root: string): void {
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
const NO_FETCH_ENV = { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };
const runGit = (cwd: string, args: string[], extra: { maxBuffer?: number; env?: NodeJS.ProcessEnv } = {}) =>
  spawnSync("git", hardened(cwd, args), { maxBuffer: extra.maxBuffer, env: { ...envWithoutGit(), ...NO_FETCH_ENV, ...extra.env } });

/** Runs git and returns raw bytes: patches must not be decoded (a non-UTF-8 file would change). */
function gitBuf(cwd: string, args: string[], opts: { okCodes?: number[]; env?: NodeJS.ProcessEnv } = {}): Buffer {
  const r = runGit(cwd, args, { maxBuffer: 512 * 1024 * 1024, env: opts.env });
  if (r.error) throw new Error(`git not available: ${r.error.message}`);
  if (!(opts.okCodes ?? [0]).includes(r.status ?? -1)) {
    throw new Error(`git ${args[0]} failed: ${r.stderr.toString().trim().split("\n").slice(-3).join(" | ")}`);
  }
  return r.stdout;
}

function git(cwd: string, args: string[], opts: { okCodes?: number[] } = {}): string {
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

function parseNameStatus(out: string): ChangedFile[] {
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const parts = line.split("\t");
      return { status: parts[0], path: parts.at(-1)! };
    });
}

function countLines(patch: string): { insertions: number; deletions: number } {
  let insertions = 0;
  let deletions = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) insertions++;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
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

/** Every changed lock file, whole, before and after. names is git's -z --name-status output, plus untracked files. */
function lockChanges(root: string, baseSha: string, treeAbs: string, names: string, untracked: string[]): LockChange[] {
  const from = new Map<string, string>(); // path after the change -> path to compare it with
  // Files that exist after the change. At a deleted path something else may stand, so it is not looked at.
  const present = new Set(untracked);
  const fields = names.split("\0");
  for (let i = 0; i + 1 < fields.length; ) {
    const status = fields[i++];
    const old = fields[i++];
    const now = /^[RC]/.test(status) ? fields[i++] : old;
    const moved = now !== old && status.startsWith("R");
    const comparable = moved && LOCKFILE.test(old) && lockFormat(old) === lockFormat(now);
    if (LOCKFILE.test(now)) from.set(now, comparable ? old : now);
    if (status !== "D") present.add(now);
    // Renamed to something that is not the same kind of lock file: the old one is gone.
    if (moved && LOCKFILE.test(old) && !(comparable && LOCKFILE.test(now))) from.set(old, old);
  }
  for (const f of untracked) if (LOCKFILE.test(f) && !from.has(f)) from.set(f, f);
  return [...from].map(([now, old]) => ({
    path: now,
    ...(old !== now ? { old_path: old } : {}),
    // Read when the summary gets to the file, so files past its limit are never loaded.
    before: () => lockBefore(root, baseSha, old),
    after: () => (present.has(now) ? lockAfter(treeAbs, now) : null),
  }));
}

/**
 * Records the change as base SHA + patch and builds the reviewers' copy at r<n>/tree.
 * Returns the info, the patch text and a hash that identifies this exact change.
 */
/** snapshotGit in a worker thread (git-worker.ts), so the event loop keeps serving meanwhile. */
export function snapshotGitAsync(spec: GitSpec, reviewDir: string, round: number): Promise<{ info: GitInfo; sha256: string }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./git-worker.js", import.meta.url), { workerData: { spec, reviewDir, round } });
    let settled = false;
    worker.once("message", (m: { ok: boolean; result?: { info: GitInfo; sha256: string }; noChanges?: boolean; message?: string }) => {
      settled = true;
      if (m.ok) resolve(m.result!);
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

export function snapshotGit(spec: GitSpec, reviewDir: string, round: number): { info: GitInfo; patch: string; sha256: string; locks: LockChange[] } {
  const repo = path.resolve(expandHome(spec.repo));
  const root = git(repo, ["rev-parse", "--show-toplevel"]).trim();
  refuseInfoAttributes(root);
  const headSha = git(root, ["rev-parse", "HEAD"]).trim();
  const branchOut = runGit(root, ["symbolic-ref", "-q", "--short", "HEAD"]);
  const branch = branchOut.status === 0 ? branchOut.stdout.toString().trim() : null;
  const notes: string[] = [];
  let baseRef: string | null = null;
  let baseSha: string;
  let patch: Buffer;
  let files: ChangedFile[];
  let untracked: string[] = [];
  let afterRef: string | null = headSha; // the tree after the change; null: the index (uncommitted)

  if (spec.mode === "uncommitted") {
    afterRef = null;
    baseSha = headSha;
    baseRef = "HEAD";
    patch = gitBuf(root, [...PATCH, "HEAD"]);
    files = parseNameStatus(git(root, ["diff", "--name-status", "--no-color", "--no-relative", "HEAD"]));
    // Untracked files, as "new file" patches, without touching the index.
    untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
    for (const f of untracked) {
      patch = Buffer.concat([patch, gitBuf(root, [...PATCH, "--no-index", "--", "/dev/null", f], { okCodes: [0, 1] })]);
      files.push({ path: f, status: "A" });
    }
  } else if (spec.mode === "base") {
    baseRef = spec.base ?? defaultBase(root);
    const baseTip = tryRev(root, baseRef);
    if (!baseTip) throw new Error(`Base "${baseRef}" not found in ${root}.`);
    baseSha = git(root, ["merge-base", baseTip, headSha]).trim();
    patch = gitBuf(root, [...PATCH, baseSha, headSha]);
    files = parseNameStatus(git(root, ["diff", "--name-status", "--no-color", "--no-relative", baseSha, headSha]));
    const commits = git(root, ["rev-list", "--count", `${baseSha}..${headSha}`]).trim();
    notes.push(`${commits} commit(s) on ${branch ?? "HEAD"} since ${baseRef}.`);
    if (git(root, ["status", "--porcelain"]).trim()) notes.push("The working tree has uncommitted changes; they are not part of this review (mode base reviews commits).");
  } else if (spec.mode === "all") {
    // The whole project at HEAD, as if every file were new (committed files only).
    baseSha = EMPTY_TREE;
    baseRef = null;
    patch = gitBuf(root, [...PATCH, EMPTY_TREE, headSha]);
    files = parseNameStatus(git(root, ["diff", "--name-status", "--no-color", "--no-relative", EMPTY_TREE, headSha]));
    if (git(root, ["status", "--porcelain"]).trim()) notes.push("The working tree has uncommitted changes; they are not part of this review (mode all reviews HEAD).");
  } else {
    const commitSha = tryRev(root, spec.commit ?? "HEAD");
    if (!commitSha) throw new Error(`Commit "${spec.commit}" not found in ${root}.`);
    baseSha = tryRev(root, `${commitSha}^`) ?? EMPTY_TREE;
    baseRef = `${commitSha.slice(0, 12)}^`;
    patch = gitBuf(root, [...PATCH, baseSha, commitSha]);
    files = parseNameStatus(git(root, ["diff", "--name-status", "--no-color", "--no-relative", baseSha, commitSha]));
    afterRef = commitSha;
  }
  // Every submodule pointer after the change, unchanged ones included (a .gitmodules edit still
  // needs them): from the index for uncommitted work, else from the reviewed commit's tree.
  const gitlinks = (afterRef ? git(root, ["ls-tree", "-r", "-z", afterRef]) : git(root, ["ls-files", "-s", "-z"]))
    .split("\0")
    .filter((e) => e.startsWith("160000 "))
    .map((e) => {
      const [meta, p] = [e.slice(0, e.indexOf("\t")), e.slice(e.indexOf("\t") + 1)];
      const sha = meta.split(" ").find((x) => /^[0-9a-f]{40,64}$/.test(x))!;
      return { path: p, sha };
    });
  if (!patch.toString("latin1").trim()) throw new NoChangesError(`No changes to review in ${root} (mode ${spec.mode}${baseRef ? ` vs ${baseRef}` : ""}).`);

  const rdir = path.join(reviewDir, `r${round}`);
  mkdirSync(rdir, { recursive: true });
  const patchFile = `r${round}/change.patch`;
  writeFileSync(path.join(reviewDir, patchFile), patch);

  // Reviewers' copy: every tracked file of the base, then the patch applied. Built with a temporary
  // index outside the repo (read-tree + checkout-index), not git archive, which drops files marked
  // export-ignore and rewrites export-subst. Nothing is written to the author's repo.
  const treeDir = `r${round}/tree`;
  const treeAbs = path.join(reviewDir, treeDir);
  mkdirSync(treeAbs, { recursive: true });
  if (baseSha !== EMPTY_TREE) {
    const env = { GIT_INDEX_FILE: path.join(rdir, ".base-index") };
    try {
      gitBuf(root, ["read-tree", baseSha], { env });
      gitBuf(root, ["checkout-index", "--all", "--force", `--prefix=${treeAbs}/`], { env });
    } finally {
      rmSync(env.GIT_INDEX_FILE, { force: true });
    }
  }
  // GIT_CEILING_DIRECTORIES stops git from treating a parent folder of the review dir as the repo.
  const apply = spawnSync("git", ["apply", "--binary", "--whitespace=nowarn", path.join(reviewDir, patchFile)], {
    cwd: treeAbs,
    env: { ...envWithoutGit(), GIT_CEILING_DIRECTORIES: path.dirname(treeAbs) },
  });
  if (apply.status !== 0) throw new Error(`Could not apply the change to the base copy: ${apply.stderr.toString().trim()}`);

  // Mode all shows every file as new, so there is nothing to compare a lock file with.
  const locks =
    spec.mode === "all"
      ? []
      : lockChanges(root, baseSha, treeAbs, git(root, ["diff", "--name-status", "-z", "-M", "--no-color", "--no-ext-diff", "--no-relative", baseSha, ...(afterRef ? [afterRef] : [])]), untracked);

  const sha256 = createHash("sha256").update(baseSha).update(patch).digest("hex");
  // Decoded only for the prompt and counts; the stored patch and the tree keep the exact bytes.
  const text = patch.toString("utf8");
  return {
    info: { repo_root: root, mode: spec.mode, base_ref: baseRef, base_sha: baseSha, head_sha: headSha, branch, patch_file: patchFile, tree_dir: treeDir, files, ...countLines(text), notes, gitlinks },
    patch: text,
    sha256,
    locks,
  };
}
