// Paths the owner keeps from reviewers (hidden_paths in the config). This file decides which
// repository an entry is about, which of its files are left out of a snapshot, and builds the
// filtered project outside the author's repository. The list comes from the config alone: an agent
// submits the work and may edit the repository, so neither has a say in it.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PACKAGE_ROOT, type HiddenRule } from "./config.js";
import { EMPTY_TREE, gitBuf, RAW, repoIdentity, runGit } from "./git.js";
import type { Snapshot } from "./types.js";

/**
 * Case and Unicode form are ignored: file systems that ignore them would open the same file. Letter by
 * letter, because toLowerCase of a whole word depends on the place (a Greek sigma at its end), and
 * through upper case, which brings together letters with two small forms. A German sharp s is "ss".
 */
const norm = (p: string) => Array.from(p.normalize("NFC"), foldLetter).join("");
function foldLetter(c: string): string {
  const small = c.toLowerCase();
  if (small === "\u00df") return "ss";
  const back = small.toUpperCase().toLowerCase();
  return back.length === small.length ? back : small;
}

/** Whether a path (from the repository's top folder) is one of the paths or lies under one; "" is the top folder itself. */
export function isUnder(p: string, paths: string[]): boolean {
  const n = norm(p).replace(/\/+$/, "");
  return paths.some((h) => h === "" || n === norm(h) || n.startsWith(`${norm(h)}/`));
}

/** The rules as a short hash, to see whether they changed since a snapshot; undefined without any. */
export function rulesHash(rules: HiddenRule[]): string | undefined {
  return rules.length ? createHash("sha256").update(JSON.stringify(rules)).digest("hex").slice(0, 16) : undefined;
}

const line = (b: Buffer) => b.toString().replace(/\n$/, "");

/** The top folder of the working tree a folder is in; null where there is none. */
function topOf(dir: string): string | null {
  const r = runGit(dir, ["rev-parse", "--show-toplevel"], { env: { LC_ALL: "C" } });
  if (r.error) throw new Error(`git not available: ${r.error.message}`);
  if (r.status === 0) return line(r.stdout);
  // Any other refusal (a repository owned by someone else, say) is not "no repository".
  if (/not a git repository/.test(r.stderr.toString())) return null;
  // Inside git's own folder or a bare repository: what counts is the working tree around that.
  if (/must be run in a work tree/.test(r.stderr.toString())) return path.dirname(dir) === dir ? null : topOf(path.dirname(dir));
  throw new Error(`hidden_paths: git could not say which repository ${dir} is in: ${r.stderr.toString().trim().split("\n")[0]}`);
}

const commonDir = (root: string) => realpathSync(line(gitBuf(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])));

function remotesOf(root: string): Set<string> {
  // Every address of every remote, as configured; exit code 1 is "none".
  const out = gitBuf(root, ["config", "--null", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"], { okCodes: [0, 1] }).toString();
  const urls = out.split("\0").filter(Boolean).map((e) => e.slice(e.indexOf("\n") + 1));
  return new Set(urls.map((u) => repoIdentity(u).toLowerCase()).filter(Boolean));
}

/** Whether a clone's history is rewritten for this clone only. */
const hasGrafts = (root: string) => existsSync(line(gitBuf(root, ["rev-parse", "--path-format=absolute", "--git-path", "info/grafts"])));

/** The first commits of every history in a clone; null when it cannot tell (a shallow clone, or grafts that rewrite its history). */
function firstCommits(root: string, revs: string[] = []): Set<string> | null {
  if (line(gitBuf(root, ["rev-parse", "--is-shallow-repository"])) === "true") return null;
  if (hasGrafts(root)) return null;
  return new Set(line(gitBuf(root, ["rev-list", "--max-parents=0", "--all", ...headOf(root), ...revs])).split("\n").filter(Boolean));
}

/** Git's id of an empty file (SHA-1 and SHA-256): empty files are all alike and say nothing. */
const EMPTY_FILES = new Set(["e69de29bb2d1d6434b8b29ae775ad8c2e48c5391", "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813"]);

const headOf = (root: string) => (runGit(root, ["rev-parse", "-q", "--verify", "HEAD^{commit}"]).status === 0 ? ["HEAD"] : []);

const usesSha256 = (root: string) => line(gitBuf(root, ["rev-parse", "--show-object-format"])) === "sha256";
/** The id git gives a content, in one of its two formats. */
const blobId = (data: Buffer, sha256: boolean) => createHash(sha256 ? "sha256" : "sha1").update(`blob ${data.length}\0`).update(data).digest("hex");

/** What a name (Latin-1, see below) holds in the working tree now, for a link where it points; null when it is no file. */
function contentOnDisk(root: string, name: string): Buffer | null {
  const file = Buffer.concat([Buffer.from(`${root}/`), Buffer.from(name, "latin1")]);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) return readlinkSync(file, { encoding: "buffer" });
  return st?.isFile() ? readFileSync(file) : null;
}
function onDisk(root: string, name: string, sha256: boolean): string | null {
  const data = contentOnDisk(root, name);
  return data && blobId(data, sha256);
}

/**
 * For git: the paths and all under them in any case and Unicode form. A little too much, so isUnder decides: a star stands
 * for non-ASCII letters, and for k, i and s, which norm also makes of some of those. */
const pathspecs = (paths: string[]) =>
  paths.includes("")
    ? [":(top)"]
    : paths.map((p) => p.normalize("NFC").replace(/[\\*?[\]]/g, "\\$&").replace(/(?:[kis]|[^\x00-\x7f])+/gi, "*")).flatMap((p) => [`:(top,icase,glob)${p}`, `:(top,icase,glob)${p}/**`]);

/** The files under the paths with every content they have now: in the index, HEAD, the commits given and on disk, ignored ones too. */
function filesUnder(root: string, paths: string[], revs: string[], sha256 = usesSha256(root)): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  const add = (name: string, id: string | null) => {
    const key = norm(asText(name));
    if (id && !EMPTY_FILES.has(id)) found.set(key, (found.get(key) ?? new Set()).add(id));
  };
  const same = usesSha256(root) === sha256;
  for (const e of [null, ...headOf(root), ...revs].flatMap((t) => entriesOf(root, t))) {
    if (e.mode === GITLINK || !isUnder(asText(e.path), paths)) continue;
    add(e.path, same ? e.id : blobId(gitBuf(root, ["cat-file", "blob", e.id]), sha256));
  }
  const onDiskNow = runGit(root, ["ls-files", "-z", "--cached", "--others", "--", ...pathspecs(paths)], { maxBuffer: 512 * 1024 * 1024, env: { LC_ALL: "C" } });
  if (onDiskNow.error || onDiskNow.status !== 0) throw new Error(`hidden_paths: the files of ${root} could not be listed: ${onDiskNow.error?.message ?? onDiskNow.stderr.toString().trim()}`);
  // Git only warns about a folder it cannot open: hidden files in there could not be compared with anything.
  for (const [, dir] of onDiskNow.stderr.toString().matchAll(/could not open directory '(.*?)\/?': /g)) {
    if (isUnder(dir, paths) || paths.some((p) => isUnder(p, [dir]))) throw new Error(`hidden_paths: the folder ${dir} in ${root} cannot be read, so its files cannot be told apart from others. Nothing was sent.`);
  }
  for (const name of fields(onDiskNow.stdout)) {
    if (isUnder(asText(name), paths)) add(name, onDisk(root, name, sha256));
  }
  return found;
}

/**
 * The repositories checked out under the paths (submodules and others), or around one of them, each
 * with what is hidden in it. The repository around them knows none of their files.
 */
function repositoriesUnder(root: string, paths: string[], revs: string[]): { top: string; paths: string[] }[] {
  const links = [null, ...headOf(root), ...revs].flatMap((t) => entriesOf(root, t)).filter((e) => e.mode === GITLINK).map((e) => e.path);
  // Git lists a repository that is no submodule as one name with a slash at its end, and nothing in it.
  const others = fields(gitBuf(root, ["ls-files", "-z", "--others", "--", ...pathspecs(paths)])).filter((n) => n.endsWith("/"));
  // Around a path: any folder above it that is a repository of its own.
  for (const p of paths) for (let up = path.posix.dirname(p); up !== "."; up = path.posix.dirname(up)) others.push(asBytes(up));
  const out: { top: string; paths: string[] }[] = [];
  for (const name of new Set([...links, ...others].map((n) => n.replace(/\/$/, "")))) {
    const rel = asText(name);
    const inside = isUnder(rel, paths) ? [""] : paths.filter((p) => isUnder(p, [rel])).map((p) => p.split("/").slice(rel.split("/").length).join("/"));
    const top = path.join(root, rel);
    if (inside.length && lstatSync(top, { throwIfNoEntry: false })?.isDirectory() && existsSync(path.join(top, ".git"))) out.push({ top, paths: inside });
  }
  return out;
}

/** Every content a file under the paths has now or had in any commit: a file moved out long ago still has it. Repositories checked out in there count too. */
function contentsUnder(root: string, paths: string[], revs: string[] = [], sha256 = usesSha256(root)): Set<string> {
  const ids = new Set([...filesUnder(root, paths, revs, sha256).values()].flatMap((x) => [...x]));
  const same = usesSha256(root) === sha256;
  const add = (id: string) => {
    if (!/^0+$/.test(id) && !EMPTY_FILES.has(id)) ids.add(same ? id : blobId(gitBuf(root, ["cat-file", "blob", id]), sha256));
  };
  const how = ["--full-history", "--diff-merges=separate", "--root", "--raw", "-z", "--no-abbrev", "--no-renames", "--no-relative", "--no-show-signature", "--format="];
  const log = fields(gitBuf(root, ["log", "--all", ...headOf(root), ...revs, ...how, "--", ...pathspecs(paths)]));
  for (let i = 0; i < log.length; i += 2) {
    const [before, after, from, to] = log[i].replace(/^\n+:?|^:/, "").split(" ");
    if (!/^[0-9a-f]{40,64}$/.test(to ?? "") || log[i + 1] === undefined) throw new Error(`hidden_paths: the history of ${root} could not be read.`);
    if (!isUnder(asText(log[i + 1]), paths)) continue;
    if (before !== GITLINK) add(from);
    if (after !== GITLINK) add(to);
  }
  for (const inner of repositoriesUnder(root, paths, revs)) for (const id of contentsUnder(inner.top, inner.paths, [], sha256)) ids.add(id);
  return ids;
}

/**
 * Whether a repository is a copy of the folder's, whatever its history says: it has at least half of
 * the hidden files in their places, with the same content. (One alike proves little: projects made
 * from one template share a few.)
 */
function holdsSame(root: string, revs: string[], folder: string, paths: string[]): boolean {
  const sha256 = usesSha256(root);
  const theirs = filesUnder(folder, paths, [], sha256);
  const ours = theirs.size ? filesUnder(root, paths, revs, sha256) : theirs;
  const alike = [...theirs].filter(([name, ids]) => meets(ids, ours.get(name) ?? [])).length;
  return alike > 0 && alike * 2 >= theirs.size;
}

const meets = (a: Set<string>, b: Iterable<string>) => [...b].some((x) => a.has(x));

/** An entry's folder with links resolved, and what keeps its files or first commits from being known. */
function folderOf(rule: HiddenRule): { folder: string | null; roots: Set<string> | null; problem: string } {
  const none = (problem: string) => ({ folder: null, roots: null, problem });
  if (!rule.folder) return none("");
  const folder = existsSync(rule.folder) ? realpathSync(rule.folder) : null;
  if (!folder) return none(`folder ${rule.folder} does not exist`);
  const top = topOf(folder);
  if (!top || realpathSync(top) !== folder) return none(`folder ${rule.folder} is not the top folder of a git repository`);
  const roots = firstCommits(folder);
  return { folder, roots, problem: roots ? "" : `folder ${rule.folder} is a shallow clone (or has info/grafts), so its first commits are not known` };
}
const unusable = (problem: string) => new Error(`hidden_paths in the config: ${problem}. Correct the entry or give its first_commits. Nothing was sent.`);

/**
 * The entries that are about the repository at root. An entry is, when any of its marks fits: the
 * folder (or a worktree of the same clone), a remote, a first commit of its history, or the same
 * hidden files in the same places, so a changed remote, another clone or a rewritten history
 * changes nothing. Throws when that cannot be told: then nothing may be sent. With builtIn (see
 * isBuiltIn) a shallow clone that no mark fits counts as one no entry is about; grafts still throw.
 */
function entriesAbout(root: string, rules: HiddenRule[], revs: string[] = [], builtIn = false): HiddenRule[] {
  const top = realpathSync(root);
  const common = commonDir(root);
  const remotes = remotesOf(root);
  let own: Set<string> | null | undefined; // read once, and only when needed
  return rules.filter((rule) => {
    const { folder, roots, problem } = folderOf(rule);
    if (folder && (folder === top || commonDir(folder) === common)) return true;
    const marks = new Set(rule.remote ? [repoIdentity(rule.remote).toLowerCase()] : []);
    if (folder) for (const r of remotesOf(folder)) marks.add(r);
    if (meets(remotes, marks) || (folder && holdsSame(root, revs, folder, rule.paths))) return true;
    const known = new Set([...rule.first_commits, ...(roots ?? [])]);
    // Without first commits only the remote would tell repositories apart, and anyone can change that.
    if (!known.size) throw unusable(problem || `folder ${rule.folder} has no commits`);
    own = own === undefined ? firstCommits(root, revs) : own;
    if (!own && builtIn && !hasGrafts(root)) return false;
    if (!own) throw new Error(`${root} is a shallow clone (or has info/grafts), so it cannot be told whether hidden_paths in the config apply to it. Fetch its full history (git fetch --unshallow). Nothing was sent.`);
    return meets(own, known);
  });
}
const pathsOf = (entries: HiddenRule[]) => [...new Set(entries.flatMap((r) => r.paths))].sort();
const ownPaths = (root: string, rules: HiddenRule[], builtIn = false) => pathsOf(entriesAbout(root, rules, [], builtIn));

/**
 * Whether a place (see places) is a file right in the rubrics folder that ships with review-bus, not in
 * a folder below it (somebody's own rubric pack). Those texts are
 * public, and a tool like nvm keeps installed packages inside its own shallow clone: a repository
 * around them that cannot be told apart is no reason to stop. One that an entry is known to be about is.
 * Only links above the package are followed: a rubrics folder that is itself a link leads to other files,
 * and a link in it is not a file that ships.
 */
const isBuiltIn = (place: string) =>
  Boolean(lstatSync(place, { throwIfNoEntry: false })?.isFile()) && [PACKAGE_ROOT, realpathSync.native(PACKAGE_ROOT)].some((dir) => path.dirname(place) === path.join(dir, "rubrics"));

/** The repository a folder or file lies in and its path there; null outside any. A place that is gone counts by its nearest folder. */
function repositoryOf(place: string): { top: string; rel: string } | null {
  let dir = path.dirname(place);
  while (!existsSync(dir)) dir = path.dirname(dir);
  const top = topOf(dir);
  if (!top) return null;
  // git's own prefix, not a comparison of paths: the same folder can be spelled in several ways.
  for (;;) {
    const prefix = runGit(dir, ["rev-parse", "--is-inside-work-tree", "--show-prefix"]);
    if (prefix.status === 0 && prefix.stdout.toString().startsWith("true\n")) {
      return { top, rel: line(prefix.stdout).slice("true\n".length) + path.relative(dir, place).split(path.sep).join("/") };
    }
    if (dir === path.dirname(dir)) throw new Error(`hidden_paths: git could not say where ${place} lies in ${top}.`);
    dir = path.dirname(dir);
  }
}

/** Every repository around a place, the nearest first, with the place's whole path in each. */
function repositoriesAround(place: string): { top: string; rel: string }[] {
  const out: { top: string; rel: string }[] = [];
  for (let at = place; path.dirname(at) !== at; ) {
    const next = repositoryOf(at);
    if (!next) break;
    const inside = out.at(-1)?.rel;
    out.push({ top: next.top, rel: inside === undefined ? next.rel : `${next.rel}/${inside}` });
    at = next.top;
  }
  return out;
}

/** What is hidden in a repository: the paths from its own top folder, and the entries they come from. */
export interface Hidden {
  paths: string[];
  entries: HiddenRule[];
}

/**
 * What is hidden in the repository at root: by the entries about it, and by those about a repository
 * around it that hide something inside it.
 */
export function hiddenIn(root: string, rules: HiddenRule[], revs: string[] = []): Hidden {
  const entries = new Set(entriesAbout(root, rules, revs));
  const paths = new Set(pathsOf([...entries]));
  for (const { top, rel } of repositoriesAround(realpathSync(root))) {
    for (const entry of entriesAbout(top, rules)) {
      for (const p of entry.paths.filter((p) => isUnder(p, [rel]) && norm(p) !== norm(rel))) {
        paths.add(p.split("/").slice(rel.split("/").length).join("/"));
        entries.add(entry);
      }
    }
  }
  return { paths: [...paths].sort(), entries: [...entries] };
}

/** Where a file really is: the end of its path and every link followed on the way, each without links above it. */
function places(file: string): string[] {
  const out: string[] = [];
  let parts = path.resolve(file).split(path.sep).filter(Boolean);
  let at: string = path.sep;
  for (let links = 0; parts.length; ) {
    const [name, ...rest] = parts;
    const next = path.join(at, name);
    if (lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) {
      if (++links > 100) throw new Error(`Too many links in ${file}.`);
      out.push(next);
      // Not path.resolve: ".." after a link inside the target goes up from where that link leads.
      const target = readlinkSync(next);
      parts = [...target.split(path.sep).filter((x) => x && x !== "."), ...rest];
      if (path.isAbsolute(target)) at = path.sep;
    } else if (name === "..") {
      at = path.dirname(at);
      parts = rest;
    } else {
      at = next;
      parts = rest;
    }
  }
  return [...out, at, ...(existsSync(file) ? [realpathSync.native(file)] : [])]; // native: the other one takes ".." in links literally
}

/** Whether a file, or a folder with all of it, lies under a hidden path of any repository around it. */
export function isHiddenFile(file: string, rules: HiddenRule[]): boolean {
  if (!rules.length) return false;
  const seen = new Map<string, string[]>();
  for (const place of places(file)) {
    const builtIn = isBuiltIn(place);
    for (const { top, rel } of repositoriesAround(place)) {
      const key = `${builtIn} ${top}`;
      if (!seen.has(key)) seen.set(key, ownPaths(top, rules, builtIn));
      if (isUnder(rel, seen.get(key)!)) return true;
    }
  }
  return false;
}

/** Whether a file has exactly the content of a hidden one: of an entry's folder, or of a repository around the place it came from. */
function hasHiddenContent(file: string, from: string, rules: HiddenRule[]): boolean {
  const data = readFileSync(file);
  if (!data.length) return false;
  const among = (root: string, paths: string[]) => paths.length > 0 && contentsUnder(root, paths).has(blobId(data, usesSha256(root)));
  const folders = rules.map((rule) => {
    const { folder, problem } = folderOf(rule);
    // As for a repository: what cannot be compared is not sent, unless the entry has first_commits to go by.
    if (problem && !rule.first_commits.length) throw unusable(problem);
    return { folder, paths: rule.paths };
  });
  const place = places(from).at(-1)!;
  return (
    folders.some(({ folder, paths }) => folder !== null && among(folder, paths)) ||
    repositoriesAround(place).some(({ top }) => among(top, ownPaths(top, rules, isBuiltIn(place))))
  );
}

/** A file given for review and the copy reviewers get of it. */
export type Copied = { source: string; copy: string };

/** Throws for a file that lies under a hidden path (or is one by another name, a hard link), and for a copy with the content of a hidden file. */
export function refuseHiddenFiles(files: string[], rules: HiddenRule[], copies: Copied[] = []): void {
  if (!rules.length) return;
  const same = (f: string) => new Error(`${f} has the content of a file that hidden_paths in the config keeps from reviewers. Nothing was sent.`);
  for (const f of files) {
    if (!existsSync(f)) continue;
    if (isHiddenFile(f, rules)) throw new Error(`${f} lies under a path that hidden_paths in the config keeps from reviewers. Nothing was sent.`);
    const st = statSync(f);
    if (st.isFile() && st.nlink > 1 && hasHiddenContent(f, f, rules)) throw same(f);
  }
  for (const { source, copy } of copies) if (hasHiddenContent(copy, source, rules)) throw same(source);
}

/** The commits of a git snapshot, without the empty tree that stands for "nothing before". */
const commitsOf = (g: { base_sha: string; head_sha: string }) => [g.base_sha, g.head_sha].filter((c) => c !== EMPTY_TREE);

/**
 * Why a snapshot may no longer be handed out: the config hides more of its work now than when it was
 * taken. Null when it may. Reads the repository only if the rules changed. dir is the review's folder.
 */
export function hiddenSince(snap: Snapshot, rules: HiddenRule[], dir: string): string | null {
  if (!rules.length || rulesHash(rules) === snap.hidden_rules) return null;
  const again = "Cancel the review and submit the work again";
  try {
    const files = [snap.source_path, snap.rubric_file, ...(snap.related ?? []).map((r) => r.source_path)].filter((f): f is string => Boolean(f));
    const copies = [
      ...(snap.source_path && snap.file ? [{ source: snap.source_path, copy: path.join(dir, snap.file) }] : []),
      ...(snap.related ?? []).map((r) => ({ source: r.source_path, copy: path.join(dir, r.markdown_file.replace(/\.md$/, `.original${path.extname(r.source_path).toLowerCase()}`)) })),
    ];
    const had = snap.git?.hidden;
    const inGit = snap.git && hiddenIn(snap.git.repo_root, rules, commitsOf(snap.git));
    const more =
      files.some((f) => isHiddenFile(f, rules)) ||
      copies.some((c) => hasHiddenContent(c.copy, c.source, rules)) ||
      (snap.git && isHiddenFile(snap.git.repo_root, rules)) ||
      // A new or changed entry may hide more contents under the same paths.
      inGit?.paths.some((p) => !isUnder(p, had?.paths ?? [])) ||
      inGit?.entries.some((r) => !had?.entries.includes(rulesHash([r])!));
    return more ? `hidden_paths in the config now covers more of this work than when it was copied, or may do so. ${again}` : null;
  } catch (err) {
    return `hidden_paths in the config changed since this work was copied, and it could not be checked again (${(err as Error).message.replace(/ Nothing was sent\.$/, "")}). ${again}`;
  }
}

/**
 * Why a new version of a document may not be made from its earlier ones: the file they came from, or
 * a text it had, is hidden by now. Goes back to the last version the author gave as a file; a version
 * made from edits lies in the review's own folder and no longer says where it came from.
 */
export function hiddenOrigin(snaps: Snapshot[], rules: HiddenRule[], dir: string): string | null {
  if (!rules.length) return null;
  const own = path.resolve(dir) + path.sep;
  for (const snap of [...snaps].reverse()) {
    if (!snap.source_path || !snap.file) return null;
    if (isHiddenFile(snap.source_path, rules) || hasHiddenContent(path.join(dir, snap.file), snap.source_path, rules)) {
      return "hidden_paths in the config now covers the document this review is about";
    }
    if (!path.resolve(snap.source_path).startsWith(own)) return null;
  }
  return null;
}

/** How many changed files of a reviewed change the rules hide now, counted as a snapshot would; null when they hide the whole repository. */
export function changedHidden(g: { repo_root: string; base_sha: string; head_sha: string }, rules: HiddenRule[]): number | null {
  if (isHiddenFile(g.repo_root, rules)) return null;
  const hidden = hiddenIn(g.repo_root, rules, commitsOf(g));
  return hidden.paths.length ? toLeaveOut(g.repo_root, hidden, [g.base_sha, g.head_sha], g.base_sha === EMPTY_TREE ? null : g.base_sha, g.head_sha, []).record.changed : 0;
}

/** What a snapshot left out because of hidden_paths. Counts only: names could tell what the files are. */
export interface HiddenRecord {
  /** The paths that applied, as the config has them. */
  paths: string[];
  /** Changed files left out, a rename counted once. */
  changed: number;
  /** Files left out of the project copy or the change, unchanged ones included. */
  files: number;
  /** Paths that matched no file (a spelling mistake, perhaps). */
  unmatched: string[];
  /** The entries that applied, each as a hash: another folder in one means more contents to compare with. */
  entries: string[];
}

// Names below are kept as Latin-1 strings, one character per byte, so that every name git can hold
// survives; asText gives the readable one.
const asBytes = (name: string) => Buffer.from(name, "utf8").toString("latin1");
const asText = (raw: string) => Buffer.from(raw, "latin1").toString("utf8");
const fields = (b: Buffer) => b.toString("latin1").split("\0").filter(Boolean);
const GITLINK = "160000";

interface Entry {
  path: string;
  mode: string;
  id: string;
}

/** The files of a tree, or of the index (null). */
function entriesOf(root: string, tree: string | null, env?: NodeJS.ProcessEnv): Entry[] {
  return fields(gitBuf(root, tree === null ? ["ls-files", "-s", "-z"] : ["ls-tree", "-r", "-z", "--full-tree", tree], { env })).map((e) => {
    const meta = e.slice(0, e.indexOf("\t")).split(" ");
    return { path: e.slice(e.indexOf("\t") + 1), mode: meta[0], id: meta.find((x) => /^[0-9a-f]{40,64}$/.test(x))! };
  });
}

/**
 * The files to leave out, by name, on both sides of a change: everything under a hidden path, any
 * file with exactly the content one has or had (git may show a move as a deletion and an addition),
 * and the other side of every rename of those.
 */
function toLeaveOut(root: string, { paths, entries }: Hidden, range: string[], before: string | null, after: string | null, untracked: string[], env?: NodeJS.ProcessEnv): { drop: Set<string>; record: HiddenRecord; isHidden: (data: Buffer) => boolean } {
  const sha256 = usesSha256(root);
  // Every content each name has before or after the change, and the pairs of names of each change.
  const contents: { path: string; id: string }[] = [];
  const pairs: [string, string][] = [];
  const note = (name: string, id: string | null) => contents.push({ path: name, id: id ?? "" });
  for (const e of [...(before === null ? [] : entriesOf(root, before)), ...entriesOf(root, after, env)]) note(e.path, e.mode === GITLINK ? null : e.id);
  const raw = fields(gitBuf(root, [...RAW, "-l1000", ...range], { env }));
  for (let i = 0; i < raw.length; ) {
    const [, mode, , id, status] = raw[i++].slice(1).split(" ");
    const from = raw[i++];
    const to = /^[RC]/.test(status) ? raw[i++] : from;
    pairs.push([from, to]);
    note(from, null);
    // An all-zero id: the content is on disk only.
    note(to, status === "D" || mode === GITLINK ? null : /^0+$/.test(id) ? onDisk(root, to, sha256) : id);
  }
  for (const f of untracked.map(asBytes)) {
    pairs.push([f, f]);
    note(f, onDisk(root, f, sha256));
  }

  const drop = new Set<string>();
  // Also what hidden files held in earlier commits: one moved out before this change is still the same file.
  const ids = contentsUnder(root, paths, [before, after].filter((c): c is string => c !== null));
  // And in the entries' own folders: another clone may hold hidden files that were never committed.
  const top = realpathSync(root);
  for (const entry of entries) {
    const { folder, problem } = folderOf(entry);
    // An entry that fits by its remote alone: hidden files that were never committed are only in its folder.
    if (!folder && problem && !entry.first_commits.length) throw unusable(problem);
    if (folder && folder !== top) for (const id of contentsUnder(folder, entry.paths, [], sha256)) ids.add(id);
  }
  const matched = new Set<string>();
  for (const c of contents) {
    const hit = paths.filter((p) => isUnder(asText(c.path), [p]));
    if (!hit.length) continue;
    hit.forEach((p) => matched.add(p));
    drop.add(c.path);
    ids.add(c.id);
  }
  ids.delete("");
  for (const id of EMPTY_FILES) ids.delete(id);
  // .gitmodules names every submodule and where it comes from: it goes when it names a hidden path.
  const modules = contents.filter((c) => c.path === ".gitmodules" && c.id);
  const now = modules.length ? contentOnDisk(root, ".gitmodules") : null;
  const texts = modules.map((c) => (now && c.id === blobId(now, sha256) ? now : gitBuf(root, ["cat-file", "blob", c.id])).toString().replace(/\\(.)/g, "$1"));
  if (texts.some((t) => paths.some((p) => norm(t).includes(norm(p))))) drop.add(".gitmodules");
  for (const c of contents) if (ids.has(c.id)) drop.add(c.path);
  let changed = 0;
  for (const [from, to] of pairs) {
    if (!drop.has(from) && !drop.has(to)) continue;
    changed++;
    drop.add(from);
    drop.add(to);
  }
  return { drop, record: { paths, changed, files: drop.size, unmatched: paths.filter((p) => !matched.has(p)), entries: entries.map((r) => rulesHash([r])!) }, isHidden: (data) => ids.has(blobId(data, sha256)) };
}

/** The same for the working tree as it is now, with names (for the owner only). */
export function hiddenNow(root: string, hidden: Hidden, untracked: string[]): { files: string[]; others: string[]; record: HiddenRecord } {
  const { drop, record } = toLeaveOut(root, hidden, ["HEAD"], "HEAD", null, untracked);
  const { paths } = hidden;
  const names = [...drop].map(asText).sort();
  return { files: names.filter((n) => isUnder(n, paths)), others: names.filter((n) => !isUnder(n, paths)), record };
}

export interface Filtered {
  record: HiddenRecord;
  drop: (name: string) => boolean;
  /** Throws when a file of the finished copy is one to leave out after all: the author may save files meanwhile. */
  check: (tree: string, files: string[]) => void;
  /** For git: an index and an object folder of our own, next to the round; the repository's objects are only read. */
  env: NodeJS.ProcessEnv;
  /** The trees (or the tree, against the working tree) to compare instead of the real ones. */
  range: string[];
  release: () => void;
}

/**
 * The project without the files to leave out: trees made in a temporary object folder in dir, so
 * that git itself never sees those files when it makes the patch and the reviewers' copy.
 * range holds the two trees of the change, or one to compare with the working tree.
 */
export function filterProject(root: string, hidden: Hidden, range: string[], emptyTree: string, untracked: string[], dir: string): Filtered {
  const { paths } = hidden;
  const [before, after = null] = range;
  const temp = path.join(dir, ".filtered");
  const release = () => rmSync(temp, { recursive: true, force: true });
  try {
    mkdirSync(path.join(temp, "objects", "info"), { recursive: true });
    const objects = line(gitBuf(root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]));
    writeFileSync(path.join(temp, "objects", "info", "alternates"), `${objects}\n`);
    const envWith = (index: string) => ({ GIT_INDEX_FILE: path.join(temp, index), GIT_OBJECT_DIRECTORY: path.join(temp, "objects") });
    const env = envWith("index");
    if (after === null) {
      // The author's index, copied before anything is read from it, so that what is staged from now
      // on is not in it. It keeps its time: git looks again at files saved after that time.
      const index = line(gitBuf(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"]));
      if (existsSync(index)) {
        const { mtimeMs } = statSync(index);
        writeFileSync(env.GIT_INDEX_FILE, readFileSync(index));
        utimesSync(env.GIT_INDEX_FILE, Math.floor(mtimeMs / 1000), Math.floor(mtimeMs / 1000));
      }
    }
    const { drop, record, isHidden } = toLeaveOut(root, hidden, range, before === emptyTree ? null : before, after, untracked, after === null ? env : undefined);
    // Mode 0 takes a name out of the index, whatever is on disk.
    const removal = Buffer.from([...drop].map((name) => `0 ${"0".repeat(emptyTree.length)}\t${name}\0`).join(""), "latin1");
    const remove = (env: NodeJS.ProcessEnv) => {
      if (drop.size) gitBuf(root, ["update-index", "-z", "--index-info"], { env, input: removal });
    };
    const treeWithout = (tree: string, i: number) => {
      if (tree === emptyTree) return tree;
      const env = envWith(`tree-${i}`);
      gitBuf(root, ["read-tree", tree], { env });
      remove(env);
      return line(gitBuf(root, ["write-tree", "--missing-ok"], { env }));
    };
    const trees = range.map(treeWithout);
    if (after === null && existsSync(env.GIT_INDEX_FILE)) remove(env);
    const check = (tree: string, files: string[]) => {
      for (const f of files) {
        const file = path.join(tree, f);
        const st = lstatSync(file, { throwIfNoEntry: false });
        if (isUnder(f, paths) || (st?.isFile() && isHidden(readFileSync(file)))) throw new Error(`Files in ${root} changed while they were copied, and a hidden one would have been included. Nothing was sent; submit again.`);
      }
    };
    return { record, drop: (name) => drop.has(asBytes(name)), check, env, range: trees, release };
  } catch (err) {
    release();
    throw err;
  }
}
