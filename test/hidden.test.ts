// hidden_paths: files the owner keeps from reviewers are in nothing a reviewer gets, however the
// repository was cloned, moved or renamed. Made-up project and names only; "ZEPHYR" marks what must stay out.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig } from "../src/config.js";
import { hiddenReport } from "../src/git.js";
import { filterProject } from "../src/hidden.js";
import { startHttp } from "../src/http.js";
import { renderReviewPage } from "../src/inbox.js";
import { snapshotRound } from "../src/snapshot.js";
import { renderSummary } from "../src/store.js";
import { Engine } from "../src/engine.js";
import type { AuthorInfo, Review } from "../src/types.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const AUTHOR: AuthorInfo = { client: "claude-code", vendor: "anthropic", vendor_source: "client" };
const REMOTE = "https://git.example/northwind/shop.git";
const SECRET = "ZEPHYR plan: buy Bluefin in March.\n".repeat(5);
/** Each project's own hidden paper: the same one in two projects would make them copies of each other. */
const paper = (name: string) => `${SECRET}Paper of ${name}.\n`;
let tmp: string;

const env = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_GLOBAL: "/dev/null" };
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] }).toString();
const put = (repo: string, files: Record<string, string | Buffer>) => {
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    writeFileSync(path.join(repo, f), c);
  }
};
const commit = (repo: string, message = "change") => {
  sh(repo, "add", "-A");
  sh(repo, "commit", "-q", "-m", message);
  return sh(repo, "rev-parse", "HEAD").trim();
};

/** The project: code, and internal papers under docs/internal. */
function project(name: string, extra: Record<string, string> = {}): string {
  const repo = path.join(tmp, name);
  mkdirSync(repo);
  sh(repo, "init", "-q", "-b", "main");
  // Every project here gets a first commit of its own.
  put(repo, { "src/app.js": "export const x = 1;\n", "docs/guide.md": `Guide to ${name}.\n`, "docs/internal/deal.md": paper(name), "docs/internal/empty.md": "", "src/empty.js": "", ...extra });
  commit(repo, `base of ${name}`);
  sh(repo, "remote", "add", "origin", REMOTE);
  return repo;
}

type Rule = { folder?: string; remote?: string; first_commits?: string[]; paths: string[] };
function writeConfig(name: string, hidden_paths: Rule[]): string {
  const file = path.join(tmp, `${name}.json`);
  const fake = (args: string[] = []) => ({ type: "command", vendor: "openai", command: process.execPath, args: [path.join(ROOT, "test/fake-reviewer.mjs"), ...args], timeout_seconds: 30 });
  const codex = path.join(ROOT, "test/fake-codex.mjs");
  writeFileSync(
    file,
    JSON.stringify({
      storage: { documents: path.join(tmp, `reviews-${name}`) },
      hidden_paths,
      merge_with: { adapter: "merger" },
      adapters: { merger: { ...fake(), args: [path.join(ROOT, "test/fake-merger.mjs")] }, fake: fake(), once: fake(["--empty-ask=1"]), person: { type: "pull" }, native: { type: "codex-review", command: codex, timeout_seconds: 30 } },
    }),
  );
  return file;
}
const engine = (name: string, hidden: Rule[]) => new Engine(loadConfig(writeConfig(name, hidden)));

type Artifact = { git: { repo: string; mode: "uncommitted" | "base" | "commit" | "all"; base?: string; commit?: string } } | { path: string };
async function review(e: Engine, artifact: Artifact, reviewers = ["fake"], extra: { related?: string[] } = {}): Promise<Review> {
  const r = await e.submit({ artifact, pages: [], rubric: "code", intent: "x", assumptions: [], criteria: [], reviewers: reviewers.map((name) => ({ name })), stage: "pre-merge", ...extra }, AUTHOR, 20);
  if (!reviewers.includes("person")) await e.settled(r.id);
  return e.get(r.id);
}
const uncommitted = (repo: string): Artifact => ({ git: { repo, mode: "uncommitted" } });
const againstMain = (repo: string): Artifact => ({ git: { repo, mode: "base", base: "main" } });

/** Everything in the last round's folder, names and contents: what any reviewer could be given or open. */
function roundText(e: Engine, r: Review): string {
  const dir = e.store.roundDir(r.id, r.rounds.length);
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((f) => `${f.name}\n${f.isFile() ? readFileSync(path.join(f.parentPath, f.name), "latin1") : ""}`)
    .join("\n");
}
function assertKept(e: Engine, r: Review, names = /ZEPHYR|deal/i): void {
  const m = roundText(e, r).match(names);
  assert.equal(m && m[0], null, "something hidden is in the round's folder");
}
const git = (r: Review) => r.rounds.at(-1)!.snapshot.git!;
const names = (r: Review) => git(r).files.map((f) => `${f.status[0]} ${f.path}`).sort();

before(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "review-bus-hidden-")));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

// Mostly waiting for git and for reviewers: a few at a time. Each test has its own project and config.
describe("hidden_paths", { concurrency: 3 }, () => {
  test("unchanged hidden files are not in the copy; the patch is the one git makes; the repository is not written to", async () => {
    const repo = project("plain");
    const e = engine("plain", [{ folder: repo, paths: ["docs/internal/"] }]);
    sh(repo, "checkout", "-q", "-b", "feature");
    put(repo, { "src/app.js": "export const x = 2;\n" });
    const head = commit(repo);
    const before = readdirSync(path.join(repo, ".git"), { recursive: true }).sort();
    const r = await review(e, againstMain(repo));
    assert.deepEqual(readdirSync(path.join(repo, ".git"), { recursive: true }).sort(), before);
    assertKept(e, r);
    assert.deepEqual(names(r), ["M src/app.js"]);
    const { entries, ...hidden } = git(r).hidden!;
    assert.deepEqual([hidden, entries.length], [{ paths: ["docs/internal"], changed: 0, files: 2, unmatched: [] }, 1]);
    const round = e.store.roundDir(r.id, 1);
    assert.equal(readFileSync(path.join(round, "change.patch"), "utf8"), sh(repo, "diff", "--binary", "main", head));
    // An empty file elsewhere is not taken for the hidden empty one.
    assert.ok(existsSync(path.join(round, "tree/src/empty.js")) && existsSync(path.join(round, "tree/docs/guide.md")));
    assert.ok(!existsSync(path.join(round, "tree/docs/internal")) && !existsSync(path.join(round, ".filtered")));
    assert.match(readFileSync(path.join(round, "prompt.md"), "utf8"), /keeps some files from reviewers; none of them changed/);
    assert.ok(!r.notes.some((n) => n.includes("hidden_paths")));
  });

  test("changed hidden files: left out in every mode, counted for the reviewers, named by path for the author", async () => {
    const repo = project("changed");
    const e = engine("changed", [{ folder: repo, paths: ["DOCS/Internal"] }]); // case does not matter
    sh(repo, "checkout", "-q", "-b", "feature");
    put(repo, { "src/app.js": "export const x = 2;\n", "docs/internal/deal.md": `${SECRET}More ZEPHYR.\n`, "docs/internal/deal2.md": "ZEPHYR two\n" });
    // Uncommitted: one hidden file changed, one new; part of it staged with another content.
    sh(repo, "add", "docs/internal/deal.md");
    put(repo, { "docs/internal/deal.md": `${SECRET}Third ZEPHYR.\n`, "src/new.js": "export const y = 1;\n" });
    const first = await review(e, uncommitted(repo));
    assertKept(e, first);
    assert.deepEqual(names(first), ["A src/new.js", "M src/app.js"]);
    assert.equal(git(first).hidden!.changed, 2);
    const head = commit(repo);
    const modes: Artifact[] = [againstMain(repo), { git: { repo, mode: "commit", commit: head } }, { git: { repo, mode: "all" } }];
    for (const a of modes) {
      const r = await review(e, a);
      assertKept(e, r);
      assert.equal(git(r).hidden!.changed, "git" in a && a.git.mode === "all" ? 3 : 2);
      assert.match(readFileSync(path.join(e.store.roundDir(r.id, 1), "prompt.md"), "utf8"), /\d changed file\(s\) are among them/);
      assert.match(r.notes.join("\n"), /Round 1: \d changed file\(s\) were kept from all reviewers by hidden_paths: under/);
      assert.match(renderSummary(r), /hidden_paths here: DOCS\/Internal\. Reviewers are not told/);
      assert.match(readFileSync(path.join(e.store.dir(r.id), "report.md"), "utf8"), /kept from all reviewers by hidden_paths/);
      assert.doesNotMatch(readFileSync(path.join(e.store.dir(r.id), "report.md"), "utf8"), /DOCS\/Internal/);
    }
  });

  test("a change of hidden files only is refused, and nothing is kept of it", async () => {
    const repo = project("only");
    const e = engine("only", [{ folder: repo, paths: ["docs/internal"] }]);
    put(repo, { "docs/internal/deal.md": "ZEPHYR changed\n" });
    await assert.rejects(review(e, uncommitted(repo)), /Every changed file .* is kept from reviewers by hidden_paths/);
    assert.deepEqual(existsSync(e.store.root) ? readdirSync(e.store.root).filter((f) => f.startsWith("rv_")) : [], []);
  });

  test("moves: a rename out of or into a hidden path, and the same content turning up elsewhere", async () => {
    const repo = project("moves", { "docs/internal/note.txt": "ZEPHYR note\n".repeat(20), "copy.txt": "ZEPHYR note\n".repeat(20), "public.txt": "Open words.\n".repeat(20) });
    const e = engine("moves", [{ folder: repo, paths: ["docs/internal"] }]);
    sh(repo, "checkout", "-q", "-b", "feature");
    // Moved out with an edit (git sees a rename), and a public file moved in.
    renameSync(path.join(repo, "docs/internal/deal.md"), path.join(repo, "plan.md"));
    put(repo, { "plan.md": `${SECRET}One more line.\n`, "src/app.js": "export const x = 2;\n" });
    renameSync(path.join(repo, "public.txt"), path.join(repo, "docs/internal/public.txt"));
    commit(repo);
    const r = await review(e, againstMain(repo));
    assertKept(e, r, /ZEPHYR|deal|plan\.md|public\.txt|copy\.txt/); // copy.txt had a hidden file's content all along
    assert.deepEqual([names(r), git(r).hidden!.changed], [["M src/app.js"], 2]);

    // The same as a deletion and an addition: uncommitted, git compares no new file with a deleted one.
    sh(repo, "checkout", "-q", "main");
    renameSync(path.join(repo, "docs/internal/deal.md"), path.join(repo, "src/moved.js"));
    put(repo, { "src/app.js": "export const x = 3;\n" });
    const u = await review(e, uncommitted(repo));
    assertKept(e, u, /ZEPHYR|deal|moved\.js/);
    assert.deepEqual([names(u), git(u).hidden!.changed], [["M src/app.js"], 2]);
    // Moved in an earlier commit, so that neither side of the change has it under the hidden path.
    commit(repo, "moved");
    assertKept(e, await review(e, { git: { repo, mode: "all" } }), /ZEPHYR|deal|moved\.js/);
    put(repo, { "src/app.js": "export const x = 4;\n" });
    const later = await review(e, uncommitted(repo));
    assertKept(e, later, /ZEPHYR|deal|moved\.js/);
    assert.equal(git(later).hidden!.changed, 0);
  });

  test("the repository is recognised without its remote, in a worktree and in another clone; an unrelated one is left alone", async () => {
    const repo = project("known");
    const e = engine("known", [{ folder: repo, paths: ["docs/internal"] }]);
    sh(repo, "worktree", "add", "-q", path.join(tmp, "known-worktree"), "-b", "side");
    sh(tmp, "clone", "-q", repo, "known-clone");
    sh(path.join(tmp, "known-clone"), "remote", "remove", "origin");
    // A fresh start with the same remote: other first commits.
    const fresh = project("known-fresh");
    sh(repo, "remote", "set-url", "origin", "git@git.example:Northwind/shop.git"); // the same address, over SSH
    for (const where of [path.join(tmp, "known-worktree"), path.join(tmp, "known-clone"), fresh]) {
      put(where, { "src/app.js": "export const x = 2;\n" });
      const r = await review(e, uncommitted(where));
      assert.equal(git(r).hidden?.files, 2, where);
      assertKept(e, r);
    }
    sh(repo, "remote", "remove", "origin");
    put(repo, { "src/app.js": "export const x = 2;\n" });
    assertKept(e, await review(e, uncommitted(repo)));
    const other = project("other");
    sh(other, "remote", "remove", "origin");
    put(other, { "src/app.js": "export const x = 2;\n" });
    const r = await review(e, uncommitted(other));
    assert.equal(git(r).hidden, undefined);
    assert.match(roundText(e, r), /ZEPHYR/);
  });

  test("in doubt nothing is sent: a shallow clone, an entry whose folder is gone; first_commits alone are enough", async () => {
    const repo = project("doubt");
    put(repo, { "src/app.js": "export const x = 2;\n" });
    commit(repo);
    const other = project("doubt-other");
    sh(other, "remote", "set-url", "origin", "https://git.example/elsewhere.git");
    put(other, { "src/app.js": "export const x = 2;\n" });
    sh(tmp, "clone", "-q", "--depth", "1", `file://${repo}`, "doubt-shallow");
    const shallow = path.join(tmp, "doubt-shallow");
    put(shallow, { "src/app.js": "export const x = 3;\n" });
    const first = sh(repo, "rev-list", "--max-parents=0", "HEAD").trim();
    const e = engine("doubt", [{ first_commits: [first], paths: ["docs/internal"] }]);
    await assert.rejects(review(e, uncommitted(shallow)), /is a shallow clone .*so it cannot be told whether hidden_paths/);
    assert.equal(git(await review(e, uncommitted(other))).hidden, undefined);
    // Grafts make a later commit look like the first one, for this clone only.
    sh(tmp, "clone", "-q", repo, "doubt-grafts");
    const grafts = path.join(tmp, "doubt-grafts");
    mkdirSync(path.join(grafts, ".git/info"), { recursive: true });
    writeFileSync(path.join(grafts, ".git/info/grafts"), `${sh(grafts, "rev-parse", "HEAD").trim()}\n`);
    await assert.rejects(review(e, { path: path.join(grafts, "docs/internal/deal.md") }), /or has info\/grafts\), so it cannot be told/);
    put(repo, { "src/app.js": "export const x = 3;\n" });
    assertKept(e, await review(e, uncommitted(repo)));
    const gone = engine("gone", [{ folder: path.join(tmp, "no-such-folder"), paths: ["docs/internal"] }]);
    await assert.rejects(review(gone, uncommitted(other)), /no-such-folder does not exist.*Nothing was sent/);
    // The remote fits, but the folder's files that were never committed cannot be compared with anything.
    // (Asked directly: a review here also stops because its rubric lies in another repository.)
    const fits = loadConfig(writeConfig("gone-remote", [{ folder: path.join(tmp, "no-such-folder"), remote: "https://git.example/elsewhere.git", paths: ["docs/internal"] }]));
    assert.throws(() => hiddenReport(other, fits.hidden_paths), /no-such-folder does not exist.*Nothing was sent/);
  });

  test("documents: a hidden file is refused as the work, as a related document and through links", async () => {
    const repo = project("documents");
    const outside = path.join(tmp, "outside");
    mkdirSync(outside);
    symlinkSync(path.join(repo, "docs/internal/deal.md"), path.join(outside, "link.md"));
    symlinkSync(path.join(repo, "docs"), path.join(outside, "papers"));
    put(outside, { "fine.md": "An open page.\n" });
    symlinkSync(path.join(outside, "fine.md"), path.join(repo, "docs/internal/open.md"));
    const e = engine("documents", [{ folder: repo, paths: ["docs/internal"] }]);
    const secret = path.join(repo, "docs/internal/deal.md");
    for (const file of [secret, path.join(outside, "link.md"), path.join(outside, "papers/internal/deal.md"), path.join(repo, "docs/internal/open.md")]) {
      await assert.rejects(review(e, { path: file }), /lies under a path that hidden_paths in the config keeps from reviewers/, file);
      await assert.rejects(review(e, { path: path.join(outside, "fine.md") }, ["fake"], { related: [file] }), /lies under a path that hidden_paths/, file);
    }
    const r = await review(e, { path: path.join(repo, "docs/guide.md") }, ["fake"], { related: [path.join(outside, "fine.md")] });
    assert.equal(r.rounds.length, 1);
    // A link whose target goes up again after another link: ".." counts from where that one leads.
    mkdirSync(path.join(repo, "docs/internal/sub"));
    symlinkSync(path.join(repo, "docs/internal/sub"), path.join(outside, "jump"));
    symlinkSync("jump/../deal.md", path.join(outside, "hop.md"));
    assert.match(readFileSync(path.join(outside, "hop.md"), "utf8"), /ZEPHYR/);
    await assert.rejects(review(e, { path: path.join(outside, "hop.md") }), /lies under a path that hidden_paths/);
    // A repository of its own inside the hidden folder.
    const inner = path.join(repo, "docs/internal/inner");
    mkdirSync(inner);
    sh(inner, "init", "-q");
    put(inner, { "a.md": "ZEPHYR\n" });
    commit(inner);
    await assert.rejects(review(e, { path: path.join(inner, "a.md") }), /lies under a path that hidden_paths/);
    put(inner, { ".git/notes.md": "ZEPHYR\n" }); // git's own folder is no working tree, but it lies in the outer one
    await assert.rejects(review(e, { path: path.join(inner, ".git/notes.md") }), /lies under a path that hidden_paths/);
    await assert.rejects(review(e, { git: { repo: inner, mode: "all" } }), /lies under a path that hidden_paths/);
  });

  test("a repository made around a hidden folder, and one with a rewritten history, keep the files hidden", async () => {
    const repo = project("around", { "docs/internal/more/x.md": "ZEPHYR x\n" });
    const e = engine("around", [{ folder: repo, paths: ["docs/internal"] }]);
    // The same project from a copied folder with a history of its own, no remote, nothing else in common.
    const copy = path.join(tmp, "around-copy");
    sh(tmp, "clone", "-q", repo, copy);
    rmSync(path.join(copy, ".git"), { recursive: true });
    sh(copy, "init", "-q");
    put(copy, { "src/app.js": "export const x = 5;\n" });
    commit(copy, "a fresh start");
    assertKept(e, await review(e, { git: { repo: copy, mode: "all" } }));
    const docs = path.join(repo, "docs");
    sh(docs, "init", "-q");
    commit(docs, "docs of their own");
    const r = await review(e, { git: { repo: docs, mode: "all" } });
    assertKept(e, r);
    assert.deepEqual([names(r), git(r).hidden!.paths], [["A guide.md"], ["internal"]]);
    // Its hidden files count for the outer repository too: as a document, and as a repository in it.
    await assert.rejects(review(e, { path: path.join(docs, "internal/deal.md") }), /lies under a path that hidden_paths/);
    const internal = path.join(docs, "internal");
    sh(internal, "init", "-q");
    commit(internal, "papers of their own");
    await assert.rejects(review(e, { git: { repo: internal, mode: "all" } }), /lies under a path that hidden_paths/);
  });

  test("a new repository with the hidden files in place but never committed is recognised, in either object format", async () => {
    const repo = project("unstaged");
    const e = engine("unstaged", [{ folder: repo, paths: ["docs/internal"] }]);
    for (const format of ["sha1", "sha256"]) {
      const fresh = path.join(tmp, `unstaged-${format}`);
      mkdirSync(fresh);
      sh(fresh, "init", "-q", `--object-format=${format}`);
      put(fresh, { "src/app.js": "export const x = 7;\n" });
      commit(fresh, "a fresh start");
      put(fresh, { "src/app.js": "export const x = 8;\n", "docs/internal/deal.md": paper("unstaged") });
      // Reviews of a SHA-256 repository may fail for other reasons; the file must not get out either way.
      const r = await review(e, uncommitted(fresh)).catch((err: Error) => err);
      if (format === "sha1") assert.ok(!(r instanceof Error), String(r));
      if (!(r instanceof Error)) assertKept(e, r);
    }
  });

  test("documents: a hard link or a copy of a hidden file, and a link that is pointed at one while the files are copied", async () => {
    const repo = project("by-content");
    const e = engine("by-content", [{ folder: repo, paths: ["docs/internal"] }]);
    const secret = path.join(repo, "docs/internal/deal.md");
    const outside = path.join(tmp, "by-content-outside");
    put(outside, { "fine.md": "An open page.\n", "copy.md": paper("by-content") });
    linkSync(secret, path.join(repo, "docs/hard.md"));
    linkSync(secret, path.join(outside, "hard.md"));
    for (const file of [path.join(repo, "docs/hard.md"), path.join(outside, "hard.md"), path.join(outside, "copy.md")]) {
      await assert.rejects(review(e, { path: file }), /has the content of a file that hidden_paths/, file);
      await assert.rejects(review(e, { path: path.join(outside, "fine.md") }, ["fake"], { related: [file] }), /has the content of a file that hidden_paths/, file);
    }
    const link = path.join(outside, "turning.md");
    symlinkSync(path.join(outside, "fine.md"), link);
    put(repo, { "src/app.js": "export const x = 2;\n" });
    const dir = path.join(tmp, "by-content-round");
    const rules = loadConfig(writeConfig("by-content", [{ folder: repo, paths: ["docs/internal"] }])).hidden_paths;
    const running = snapshotRound({ git: { repo, mode: "uncommitted" } }, [], dir, 1, e.config.browser, [link], { rules });
    // The round's folder is made after the first check: from here on the files are copied.
    while (!existsSync(path.join(dir, "r1"))) await new Promise((next) => setImmediate(next));
    rmSync(link);
    symlinkSync(secret, link);
    const snap = await running;
    assert.equal(readFileSync(path.join(dir, snap.related![0].markdown_file), "utf8").trim(), "An open page.");
  });

  test("what is staged or saved while the files are copied cannot bring a hidden file in", () => {
    const repo = project("race");
    put(repo, { "src/app.js": "export const x = 2;\n" });
    const dir = path.join(tmp, "race-round");
    mkdirSync(dir);
    const f = filterProject(repo, { paths: ["docs/internal"], entries: [] }, [sh(repo, "rev-parse", "HEAD").trim()], "4b825dc642cb6eb9a060e54bf8d69288fbee4904", [], dir);
    try {
      put(repo, { "docs/internal/late.md": "ZEPHYR late\n" });
      sh(repo, "add", "-A");
      const seen = execFileSync("git", ["diff", "--name-only", ...f.range], { cwd: repo, env: { ...env, ...f.env } }).toString();
      assert.equal(seen, "src/app.js\n");
      const tree = path.join(dir, "tree");
      put(tree, { "src/app.js": paper("race"), "src/fine.js": "fine\n" });
      assert.doesNotThrow(() => f.check(tree, ["src/fine.js"]));
      assert.throws(() => f.check(tree, ["src/app.js"]), /changed while they were copied/);
      assert.throws(() => f.check(tree, ["docs/internal/late.md"]), /changed while they were copied/);
    } finally {
      f.release();
    }
  });

  test("a rubric hidden while a person has yet to claim the work is not handed out", async () => {
    const own = project("rubric-later");
    put(own, { "docs/internal/rubrics/code.md": readFileSync(path.join(ROOT, "rubrics/code.md"), "utf8") });
    const withRubrics = (hidden: Rule[]) => {
      const f = writeConfig("rubric-later", hidden);
      writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), rubric_paths: [path.join(own, "docs/internal/rubrics")] }));
      return f;
    };
    const e = new Engine(loadConfig(withRubrics([])));
    const waiting = await review(e, { path: path.join(own, "docs/guide.md") }, ["person"]);
    withRubrics([{ folder: own, paths: ["docs/internal"] }]);
    assert.throws(() => e.claim(waiting.id, "person", { by: "Ana", client: null }), /hidden_paths in the config now covers more/);
  });

  test("another rubric that turns up in a hidden folder while the files are copied is not sent", async () => {
    const repo = project("rubric-turned");
    const file = writeConfig("rubric-turned", [{ folder: repo, paths: ["docs/internal"] }]);
    const folder = path.join(repo, "docs/internal/rubrics");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), rubric_paths: [path.join(ROOT, "rubrics"), folder] }));
    const e = new Engine(loadConfig(file));
    // The round is saved after its snapshot and before its prompt is made.
    const save = e.store.save.bind(e.store);
    e.store.save = (r) => {
      put(folder, { "code.md": `${readFileSync(path.join(ROOT, "rubrics/code.md"), "utf8")}\nZEPHYR rule.\n` });
      save(r);
    };
    const r = await review(e, { path: path.join(repo, "docs/guide.md") }, ["fake", "person"]);
    await e.settled(r.id);
    const done = e.get(r.id);
    for (const run of done.rounds[0].reviewers) assert.match(run.error ?? "", /rubrics\/code\.md lies under a path that hidden_paths/, run.name);
    assertKept(e, done, /ZEPHYR/);
  });

  test("the web inbox shows no file of a round that hidden_paths covers by now", async () => {
    const repo = project("inbox");
    put(repo, { "docs/internal/deal.md": "ZEPHYR 2\n" });
    const e = engine("inbox", []);
    const r = await review(e, uncommitted(repo));
    const s = await startHttp(new Engine({ ...e.config, http: { ...e.config.http, token_file: path.join(tmp, "inbox-token") } }), { port: 0, host: "127.0.0.1" });
    try {
      const token = readFileSync(path.join(tmp, "inbox-token"), "utf8").trim();
      const login = await fetch(`${s.url}inbox/login`, { method: "POST", redirect: "manual", headers: { origin: s.url.replace(/\/$/, "") }, body: new URLSearchParams({ token }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0];
      const get = async () => {
        const res = await fetch(`${s.url}inbox/review/${r.id}/file/${git(r).patch_file}`, { headers: { cookie } });
        return [res.status, await res.text()] as const;
      };
      const before = await get();
      assert.equal(before[0], 200);
      assert.match(before[1], /ZEPHYR 2/);
      writeConfig("inbox", [{ folder: repo, paths: ["docs/internal"] }]);
      const after = await get();
      assert.equal(after[0], 400);
      assert.match(after[1], /hidden_paths in the config now covers more/);
      assert.doesNotMatch(after[1], /ZEPHYR/);
    } finally {
      s.close();
    }
  });

  test("a rewritten history that deletes the hidden files is still recognised when they are hidden later", async () => {
    const repo = project("deleted");
    const copy = path.join(tmp, "deleted-copy");
    sh(tmp, "clone", "-q", repo, copy);
    rmSync(path.join(copy, ".git"), { recursive: true });
    sh(copy, "init", "-q", "-b", "main");
    put(copy, { "src/app.js": "export const x = 5;\n" });
    const main = commit(copy, "a fresh start");
    sh(copy, "remote", "add", "origin", "https://git.example/northwind/other.git");
    sh(copy, "checkout", "-q", "-b", "feature");
    rmSync(path.join(copy, "docs/internal"), { recursive: true });
    const head = commit(copy, "without the papers");
    const e = engine("deleted", []);
    const waiting = await review(e, againstMain(copy), ["person"]);
    const r = await review(e, againstMain(copy));
    writeConfig("deleted", [{ folder: repo, paths: ["docs/internal"] }]);
    assert.throws(() => e.claim(waiting.id, "person", { by: "Ana", client: null }), /hidden_paths in the config now covers more/);
    const stops = e.gate({ review_id: r.id, repo: "https://git.example/northwind/other.git", pr: "7", target: "main", target_sha: main, head, author: "anthropic" }).stops;
    assert.match(stops.join("\n"), /changed file\(s\) are kept from reviewers by hidden_paths added since the review/);
  });

  test("another clone: an exact copy of a hidden file that was never committed", async () => {
    const repo = project("two-clones");
    sh(tmp, "clone", "-q", repo, "two-clones-other");
    const other = path.join(tmp, "two-clones-other");
    put(repo, { "docs/internal/new.md": "ZEPHYR contract\n" });
    put(other, { "src/app.js": "export const x = 2;\n", "src/pasted.md": "ZEPHYR contract\n" });
    const e = engine("two-clones", [{ folder: repo, paths: ["docs/internal"] }]);
    const r = await review(e, uncommitted(other));
    assertKept(e, r, /ZEPHYR|pasted/);
    assert.deepEqual([names(r), git(r).hidden!.changed], [["M src/app.js"], 1]);
    // Copied while the entry had no folder to compare with: not handed out once it has one.
    const first = sh(repo, "rev-list", "--max-parents=0", "HEAD").trim();
    writeConfig("two-clones", [{ first_commits: [first], paths: ["docs/internal"] }]);
    const waiting = await review(e, uncommitted(other), ["person"]);
    assert.match(roundText(e, waiting), /ZEPHYR contract/);
    writeConfig("two-clones", [{ folder: repo, first_commits: [first], paths: ["docs/internal"] }]);
    assert.throws(() => e.claim(waiting.id, "person", { by: "Ana", client: null }), /hidden_paths in the config now covers more of this work/);
  });

  test("a hidden folder that cannot be opened stops the review; another one does not", { skip: process.getuid?.() === 0 && "root opens every folder" }, async () => {
    const repo = project("locked");
    put(repo, { "docs/internal/client's closed/plan.md": "ZEPHYR closed\n", "src/closed/x.md": "x\n", "src/app.js": "export const x = 2;\n" });
    const page = path.join(tmp, "locked-page");
    put(page, { "copy.md": "ZEPHYR closed\n" });
    const e = engine("locked", [{ folder: repo, paths: ["docs/internal"] }]);
    const inside = path.join(repo, "docs/internal/client's closed");
    const beside = path.join(repo, "src/closed");
    try {
      chmodSync(inside, 0);
      await assert.rejects(review(e, { path: path.join(page, "copy.md") }), /docs\/internal\/client's closed in .* cannot be read/);
      chmodSync(inside, 0o755);
      chmodSync(beside, 0);
      await assert.rejects(review(e, { path: path.join(page, "copy.md") }), /has the content of a file that hidden_paths/);
    } finally {
      chmodSync(inside, 0o755);
      chmodSync(beside, 0o755);
    }
  });

  test("a path spelled in another Unicode form than git has it: files moved out of it earlier stay hidden", async () => {
    const repo = project("unicode", { "docs/caf\u00e9/menu.md": "ZEPHYR menu\n", "docs/\u212aelvin/menu.md": "ZEPHYR kelvin menu\n" });
    renameSync(path.join(repo, "docs/caf\u00e9/menu.md"), path.join(repo, "src/menu.md"));
    renameSync(path.join(repo, "docs/\u212aelvin/menu.md"), path.join(repo, "src/menu2.md"));
    commit(repo, "moved");
    for (const name of ["cafe\u0301", "CAF\u00c9"]) {
      const e = engine("unicode", [{ folder: repo, paths: ["docs/internal", `docs/${name}`, name.startsWith("c") ? "docs/kelvin" : "docs/\u212aelvin"] }]);
      assertKept(e, await review(e, { git: { repo, mode: "all" } }), /ZEPHYR|menu/);
    }
  });

  test("documents outside any repository are not sent while an entry's folder cannot be compared", async () => {
    const repo = project("unusable");
    sh(tmp, "clone", "-q", "--depth", "1", `file://${repo}`, "unusable-shallow");
    const page = path.join(tmp, "unusable-page");
    put(page, { "fine.md": "An open page.\n" });
    const doc = { path: path.join(page, "fine.md") };
    const folders: [string, RegExp][] = [
      [path.join(tmp, "unusable-gone"), /unusable-gone does not exist.*Nothing was sent/],
      [path.join(repo, "docs"), /is not the top folder of a git repository/],
      [page, /is not the top folder of a git repository/],
    ];
    for (const [folder, why] of folders) await assert.rejects(review(engine("unusable", [{ folder, paths: ["docs/internal"] }]), doc), why);
    // One commit is a whole history; with a second one the clone is cut off.
    put(repo, { "src/app.js": "export const x = 2;\n" });
    commit(repo);
    sh(tmp, "clone", "-q", "--depth", "1", `file://${repo}`, "unusable-cut");
    await assert.rejects(review(engine("unusable", [{ folder: path.join(tmp, "unusable-cut"), paths: ["docs/internal"] }]), doc), /is a shallow clone/);
    const first = sh(repo, "rev-list", "--max-parents=0", "HEAD").trim();
    const known = engine("unusable", [{ folder: path.join(tmp, "unusable-gone"), first_commits: [first], paths: ["docs/internal"] }]);
    assert.equal((await review(known, doc)).rounds.length, 1);
  });

  test("a .gitmodules that is a link, also one that leads nowhere, is read as the link it is", async () => {
    const repo = project("modules-link");
    symlinkSync("no/such/file", path.join(repo, ".gitmodules"));
    // Git itself refuses to commit or copy such a link, so rb hidden is where it can turn up.
    const rules = loadConfig(writeConfig("modules-link", [{ folder: repo, paths: ["docs/internal"] }])).hidden_paths;
    assert.match(hiddenReport(repo, rules), /docs\/internal: 2 file\(s\)$/);
  });

  test("findings are not given to the merge model once the work they quote is hidden", async () => {
    const repo = project("merging", { "docs/proposal.md": readFileSync(path.join(ROOT, "test/fixtures/proposal-bluefin.md"), "utf8") });
    const e = engine("merging", []);
    const artifact = { path: path.join(repo, "docs/proposal.md") };
    // The person finds what the other reviewer found.
    const answer = async (id: string, n: number) => {
      const work = e.claim(id, "person", { by: "Ana", client: null });
      const file = path.join(e.store.roundDir(id, n), "fake.json");
      while (!existsSync(file)) await new Promise((next) => setTimeout(next, 20));
      return () => e.post(id, "person", work.token, { output: JSON.parse(readFileSync(file, "utf8")) }, { waitSeconds: 20 });
    };
    const { id } = await review(e, artifact, ["fake", "person"]);
    await (await answer(id, 1))();
    await e.settled(id);
    const first = e.get(id).rounds[0];
    assert.equal(first.merge?.method, "model");
    await e.respond(id, first.findings.map((f) => ({ finding_id: f.finding_id, status: "rejected" as const, note: "Agreed with the client." })), { resubmit: true });
    const post = await answer(id, 2);
    writeConfig("merging", [{ folder: repo, paths: ["docs"] }]);
    await post();
    await e.settled(id);
    const second = e.get(id).rounds[1];
    assert.equal(second.merge?.method, "rules");
    assert.match(second.merge?.error ?? "", /hidden_paths in the config now covers more/);
    assert.match(second.repeat_check?.error ?? "", /hidden_paths in the config now covers more/);
  });

  test("a rubric from a hidden folder is refused", async () => {
    const repo = project("rubric");
    mkdirSync(path.join(repo, "docs/internal/rubrics"));
    copyFileSync(path.join(ROOT, "rubrics/code.md"), path.join(repo, "docs/internal/rubrics/code.md"));
    const file = writeConfig("rubric", [{ folder: repo, paths: ["docs/internal"] }]);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), rubric_paths: [path.join(repo, "docs/internal/rubrics")] }));
    await assert.rejects(review(new Engine(loadConfig(file)), { path: path.join(repo, "docs/guide.md") }), /rubrics\/code\.md lies under a path that hidden_paths/);
  });

  test("submodules and lock files under a hidden path, and Codex's native review of what is left", async () => {
    const lib = project("lib", { "src/app.js": "export const lib = 1;\n" });
    const lock = (v: string) => JSON.stringify({ name: "shop", lockfileVersion: 3, packages: { "": {}, "node_modules/zephyr-deal": { version: v, resolved: `https://registry.example/z-${v}.tgz`, integrity: `sha512-${v}` } } });
    const repo = project("parts", { "docs/internal/tool/package-lock.json": lock("1.0.0") });
    sh(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "docs/internal/lib");
    sh(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "vendor/lib");
    commit(repo, "submodules");
    sh(repo, "checkout", "-q", "-b", "feature");
    put(repo, { "src/app.js": "export const x = 2;\n", "docs/internal/tool/package-lock.json": lock("2.0.0") });
    commit(repo);
    const e = engine("parts", [{ folder: repo, paths: ["docs/internal"] }]);
    const r = await review(e, againstMain(repo), ["native", "fake"]);
    // .gitmodules names the hidden submodule, so it is left out too.
    assertKept(e, r, /ZEPHYR|package-lock|internal|gitmodules/i);
    assert.deepEqual(git(r).gitlinks!.map((g) => g.path), ["vendor/lib"]);
    assert.deepEqual(git(r).locks, []);
    assert.equal(r.rounds[0].reviewers.find((x) => x.name === "native")!.error, null);
  });

  test("names and content that git keeps byte for byte survive the filtering", async () => {
    const odd = 'docs/inter\nnal "x".md';
    const repo = project("names", { [odd]: "Open, with an odd name.\n", "docs/internalised.md": "Open too.\n", "caf\u00e9/geheim.md": "ZEPHYR\n", "docs/ordner \u0161/deal.md": "ZEPHYR\n" });
    const e = engine("names", [{ folder: repo, paths: ["docs/internal", "cafe\u0301", "./docs/ordner \u0161"] }]);
    put(repo, { [odd]: "Changed.\n", "caf\u00e9/geheim.md": "ZEPHYR 2\n", "bin.dat": Buffer.from([0, 255, 1, 254]) });
    const r = await review(e, uncommitted(repo));
    assertKept(e, r, /ZEPHYR|geheim|deal/);
    const tree = path.join(e.store.roundDir(r.id, 1), "tree");
    assert.equal(readFileSync(path.join(tree, odd), "utf8"), "Changed.\n");
    assert.deepEqual([...readFileSync(path.join(tree, "bin.dat"))], [0, 255, 1, 254]);
    assert.ok(existsSync(path.join(tree, "docs/internalised.md")));
  });

  test("the config counts as it is now: at a new round, before a second try and when a person claims the work", async () => {
    const repo = project("now");
    put(repo, { "src/app.js": "export const x = 2;\n" });
    const rule = [{ folder: repo, paths: ["docs/internal"] }];
    const e = engine("now", []);
    const waiting = await review(e, uncommitted(repo), ["person"]);
    assert.match(roundText(e, waiting), /ZEPHYR/);
    const claimed = await review(e, uncommitted(repo), ["person"]);
    const work = e.claim(claimed.id, "person", { by: "Ana", client: null });
    // Asked again after an unusable answer: the entry is added in between.
    const update = e.store.update.bind(e.store);
    e.store.update = (id, change) => {
      if (existsSync(path.join(e.store.roundDir(id, 1), "internal", "once.unusable.json"))) {
        e.store.update = update;
        writeConfig("now", rule);
      }
      return update(id, change);
    };
    const again = await review(e, uncommitted(repo), ["once"]);
    assert.match(again.rounds[0].reviewers[0].error!, /not asked again: hidden_paths in the config now covers more of this work/);
    assert.equal(readFileSync(path.join(e.store.roundDir(again.id, 1), "empty-ask-calls"), "utf8").length, 1);
    assert.throws(() => e.claim(waiting.id, "person", { by: "Ana", client: null }), /hidden_paths in the config now covers more of this work.*Nothing was sent/);
    assert.throws(() => e.claimedFile(claimed.id, "person", work.token, git(claimed).patch_file), /hidden_paths in the config now covers more/);
    // Made under the entry: it can be claimed, also after an entry about another repository was added.
    const kept = await review(e, uncommitted(repo), ["person"]);
    assertKept(e, kept);
    const other = project("now-other", { "src/app.js": "export const other = 1;\n" });
    sh(other, "remote", "remove", "origin");
    writeConfig("now", [...rule, { folder: other, paths: ["src"] }]);
    assert.ok(e.claim(kept.id, "person", { by: "Ana", client: null }).token);
  });

  test("gate: a change with hidden files always needs a person; unchanged ones do not stop it", async () => {
    const repo = project("gated");
    const main = sh(repo, "rev-parse", "main").trim();
    const e = engine("gated", [{ folder: repo, paths: ["docs/internal"] }]);
    const ask = async () => {
      const head = sh(repo, "rev-parse", "HEAD").trim();
      const r = await review(e, againstMain(repo));
      assert.equal(r.state, "approved");
      return e.gate({ review_id: r.id, repo: REMOTE, pr: "7", target: "main", target_sha: main, head, author: "anthropic" });
    };
    sh(repo, "checkout", "-q", "-b", "feature");
    put(repo, { "src/app.js": "export const x = 2;\n" });
    commit(repo);
    assert.deepEqual((await ask()).stops, []);
    // Hidden only after the review: the files it changed, and others.
    const head = sh(repo, "rev-parse", "HEAD").trim();
    const r = await review(e, againstMain(repo));
    const gate = () => e.gate({ review_id: r.id, repo: REMOTE, pr: "7", target: "main", target_sha: main, head, author: "anthropic" }).stops;
    writeConfig("gated", [{ folder: repo, paths: ["docs"] }]);
    assert.deepEqual(gate(), []);
    writeConfig("gated", [{ folder: repo, paths: ["src"] }]);
    assert.deepEqual(gate(), ["1 changed file(s) are kept from reviewers by hidden_paths added since the review"]);
    // An exact copy of a file that is hidden since.
    sh(repo, "checkout", "-q", "-b", "copied", "main");
    put(repo, { "src/copied.md": paper("gated") });
    const copied = commit(repo);
    writeConfig("gated", []);
    const c = await review(e, againstMain(repo));
    writeConfig("gated", [{ folder: repo, paths: ["docs/internal"] }]);
    assert.deepEqual(e.gate({ review_id: c.id, repo: REMOTE, pr: "8", target: "main", target_sha: main, head: copied, author: "anthropic" }).stops, ["1 changed file(s) are kept from reviewers by hidden_paths added since the review"]);
    sh(repo, "checkout", "-q", "feature");
    writeConfig("gated", [{ folder: path.join(tmp, "gone"), paths: ["src"] }]);
    assert.match(gate().join(), /changed since the review and could not be checked/);
    writeConfig("gated", [{ folder: repo, paths: ["docs/internal"] }]);
    put(repo, { "docs/internal/deal.md": "ZEPHYR 2\n" });
    commit(repo);
    assert.deepEqual((await ask()).stops, ["1 changed file(s) are kept from reviewers by hidden_paths, so nobody reviewed them"]);
  });

  test("settings: a mistake is an error, not a path that hides nothing; rb hidden shows what is kept", async () => {
    const repo = project("settings");
    const bad: [Rule, RegExp][] = [
      [{ remote: REMOTE, paths: ["docs"] }, /a remote alone is not enough/],
      [{ folder: repo, paths: [] }, /paths/],
      ...["/docs", "../docs", "docs/*.md", "docs//x", ".", "", "docs\\internal"].map((p): [Rule, RegExp] => [{ folder: repo, paths: [p] }, /without wildcards/]),
      [{ folder: repo, path: ["docs"], paths: ["docs"] } as Rule, /path/],
    ];
    for (const [rule, message] of bad) assert.throws(() => engine("bad", [rule]), message, JSON.stringify(rule));

    const e = engine("settings", [{ folder: repo, paths: ["docs/internal", "docs/intrenal"] }]);
    put(repo, { "src/app.js": "export const x = 2;\n", "copy.md": paper("settings") });
    const r = await review(e, uncommitted(repo));
    assert.match(r.notes.join("\n"), /A path in hidden_paths matches no file of this project/);
    assert.match(renderSummary(r), /Matches no file: docs\/intrenal\./);
    const rb = (folder: string) => spawnSync(process.execPath, [path.join(ROOT, "dist/src/cli.js"), "hidden", folder], { env: { ...process.env, REVIEW_BUS_CONFIG: path.join(tmp, "settings.json") }, encoding: "utf8" });
    const shown = rb(repo);
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /docs\/internal: 2 file\(s\)\n {2}docs\/intrenal: MATCHES NO FILE/);
    assert.match(shown.stdout, /content of a hidden file[^\n]*\n {2}"copy\.md"/);
    const other = project("settings-other");
    sh(other, "remote", "remove", "origin");
    assert.match(rb(other).stdout, /No entry of hidden_paths is about/);
  });

  test("a server started without a config file finds one made later", async () => {
    const repo = project("first-config");
    put(repo, { "src/app.js": "export const x = 2;\n" });
    const file = writeConfig("first-config", []);
    const e = new Engine({ ...loadConfig(file), config_file: null });
    writeConfig("first-config", [{ folder: repo, paths: ["docs/internal"] }]);
    const had = process.env.REVIEW_BUS_CONFIG;
    process.env.REVIEW_BUS_CONFIG = file;
    try {
      const r = await review(e, uncommitted(repo));
      assertKept(e, r);
      assert.equal(git(r).hidden!.files, 2);
      writeFileSync(file, "{ not json");
      await assert.rejects(review(e, uncommitted(repo)), /Could not re-read the config, so nothing was sent/);
    } finally {
      if (had === undefined) delete process.env.REVIEW_BUS_CONFIG;
      else process.env.REVIEW_BUS_CONFIG = had;
    }
  });

  test("upper and lower case of other alphabets: a Greek sigma at the end of a name, a German sharp s", async () => {
    const small = "\u03c3\u03c5\u03bc\u03b2\u03b1\u03c3\u03b5\u03b9\u03c2"; // "contracts", with the final sigma
    const repo = project("letters", { [`${small.toUpperCase()}/deal.md`]: "ZEPHYR one\n", "STRASSE/deal.md": "ZEPHYR two\n" });
    const moved = path.join(repo, `${small.toUpperCase()}/deal.md`);
    const e = engine("letters", [{ folder: repo, paths: [small, "stra\u00dfe", "docs/internal"] }]);
    sh(repo, "checkout", "-q", "-b", "feature");
    // One changed in its place, and one moved out: found again only by what the hidden path held earlier.
    rmSync(moved);
    commit(repo, "gone");
    put(repo, { "src/pasted.md": "ZEPHYR one\n", "STRASSE/deal.md": "ZEPHYR three\n", "src/app.js": "export const x = 2;\n" });
    commit(repo);
    const r = await review(e, { git: { repo, mode: "commit", commit: "HEAD" } });
    assertKept(e, r);
    assert.deepEqual([names(r), git(r).hidden!.changed], [["M src/app.js"], 2]);
  });

  test("a document whose file is hidden by now gets no new round from the text kept earlier", async () => {
    const repo = project("edited");
    // The fake reviewer finds something to block in the fictional proposal, so there is a next round.
    put(repo, { "notes/plan.md": `${readFileSync(path.join(ROOT, "test/fixtures/proposal-bluefin.md"), "utf8")}\nCosts: 10.\n` });
    const rule: Rule[] = [{ folder: repo, paths: ["notes"] }];
    const e = engine("edited", []);
    const artifact = { path: path.join(repo, "notes/plan.md") };
    const next = async (id: string, from: string, to: string) => {
      const answers = e.get(id).rounds.at(-1)!.findings.filter((f) => f.blocking).map((f) => ({ finding_id: f.finding_id, status: "accepted" as const }));
      await e.respond(id, answers, { resubmit: true, changes: [{ find: from, replace: to }] });
      await e.settled(id);
    };
    const one = await review(e, artifact);
    const two = await review(e, artifact);
    await next(two.id, "Costs: 10.", "Costs: 11.");
    assert.equal(e.get(two.id).rounds.length, 2);
    writeConfig("edited", rule);
    // Edited from the file's own round, and from a round that was itself made from edits.
    await assert.rejects(next(one.id, "Costs: 10.", "Costs: 12."), /now covers the document this review is about.*Nothing was sent/);
    await assert.rejects(next(two.id, "Costs: 11.", "Costs: 12."), /now covers the document this review is about/);
    // The file is gone meanwhile: where it was still counts.
    rmSync(artifact.path);
    await assert.rejects(next(two.id, "Costs: 11.", "Costs: 12."), /now covers the document this review is about/);
    assert.deepEqual([e.get(one.id).rounds.length, e.get(two.id).rounds.length], [1, 2]);
  });

  test("work prepared before 0.8.0 is handed out only if its prompt has today's rubric", async () => {
    const repo = project("older");
    const folder = path.join(repo, "docs/internal/rubrics");
    const text = readFileSync(path.join(ROOT, "rubrics/code.md"), "utf8");
    put(folder, { "code.md": `${text}\nZEPHYR rule.\n` });
    const file = writeConfig("older", []);
    const plain = readFileSync(file, "utf8");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(plain), rubric_paths: [folder] }));
    const older = (id: string, e: Engine) => e.store.update(id, (r) => void delete r.rounds[0].snapshot.rubric_file);
    const page = { path: path.join(repo, "docs/guide.md") };
    const custom = new Engine(loadConfig(file));
    const secret = await review(custom, page, ["person"]);
    assert.match(roundText(custom, secret), /ZEPHYR rule/);
    older(secret.id, custom);
    writeConfig("older", [{ folder: repo, paths: ["docs/internal"] }]);
    const e = new Engine(loadConfig(file));
    assert.throws(() => e.claim(secret.id, "person", { by: "Ana", client: null }), /prepared by an older review-bus.*Nothing was sent/);
    // With the rubric that ships with review-bus nothing changes.
    const open = await review(e, page, ["person"]);
    older(open.id, e);
    assert.ok(e.claim(open.id, "person", { by: "Ana", client: null }).prompt);
  });

  test("copies of files from a submodule, or another repository, checked out under a hidden path", async () => {
    const lib = project("inner-lib", { "src/app.js": "export const lib = 1;\n", "plans/zeta.md": "ZEPHYR in the submodule\n", "open.md": "Open text of the library.\n" });
    const repo = project("outer");
    for (const place of ["docs/internal/lib", "vendor/lib"]) sh(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, place);
    commit(repo, "submodules");
    put(repo, { "docs/internal/loose/never.md": "ZEPHYR in a loose repository\n" });
    sh(path.join(repo, "docs/internal/loose"), "init", "-q");
    put(repo, { "src/a.md": "ZEPHYR in the submodule\n", "src/b.md": "ZEPHYR in a loose repository\n", "src/app.js": "export const x = 2;\n" });
    const e = engine("outer", [{ folder: repo, paths: ["docs/internal"] }]);
    const r = await review(e, uncommitted(repo));
    assertKept(e, r);
    assert.deepEqual(names(r), ["M src/app.js"]);
    for (const f of ["src/a.md", "src/b.md"]) await assert.rejects(review(e, { path: path.join(repo, f) }), /has the content of a file that hidden_paths/);
    // A path inside the submodule hides that part only, also for a document that lies in the submodule itself.
    writeConfig("outer", [{ folder: repo, paths: ["vendor/lib/plans", "docs/internal/loose"] }]);
    put(repo, { "vendor/lib/copy.md": "ZEPHYR in the submodule\n", "src/open.md": "Open text of the library.\n" });
    await assert.rejects(review(e, { path: path.join(repo, "vendor/lib/copy.md") }), /has the content of a file that hidden_paths/);
    await assert.rejects(review(e, { path: path.join(repo, "src/a.md") }), /has the content of a file that hidden_paths/);
    assert.ok((await review(e, { path: path.join(repo, "src/open.md") })).rounds.length);
  });

  test("the inbox page of waiting work gives the number of files kept back, not the paths", async () => {
    const repo = project("inbox-names");
    put(repo, { "docs/internal/deal.md": "ZEPHYR 2\n", "src/app.js": "export const x = 2;\n" });
    const e = engine("inbox-names", [{ folder: repo, paths: ["docs/internal", "legal/bluefin"] }]);
    const r = await review(e, uncommitted(repo), ["person"]);
    const shown = renderReviewPage(e, r.id, null);
    assert.match(shown, /Claim and review/);
    assert.match(shown, /1 changed file\(s\) were kept from all reviewers/);
    assert.doesNotMatch(shown, /docs\/internal|legal|bluefin/i);
    assert.match(renderSummary(r), /docs\/internal, legal\/bluefin\. Matches no file: legal\/bluefin/);
  });

  test("review-bus installed inside a shallow clone (as with nvm): its own rubrics do not stop reviews, anything else there still does", async () => {
    const repo = project("nvm-shop");
    put(repo, { "docs/internal/rubric.md": "ZEPHYR rubric\n", "src/app.js": "export const x = 2;\n" });
    const upstream = project("nvm-upstream");
    sh(upstream, "remote", "set-url", "origin", "https://git.example/tools/nvm.git");
    put(upstream, { "nvm.sh": "# 2\n" });
    commit(upstream);
    sh(tmp, "clone", "-q", "--depth", "1", `file://${upstream}`, "nvm");
    const pkg = path.join(tmp, "nvm/versions/node/lib/node_modules/review-bus");
    mkdirSync(pkg, { recursive: true });
    for (const part of ["dist/src", "rubrics", "package.json"]) cpSync(path.join(ROOT, part), path.join(pkg, part), { recursive: true });
    symlinkSync(path.join(ROOT, "node_modules"), path.join(pkg, "node_modules"));
    const config = writeConfig("nvm", [{ folder: repo, paths: ["docs/internal"] }]);
    const rb = (...args: string[]) => spawnSync(process.execPath, [path.join(pkg, "dist/src/cli.js"), ...args, "--rubric", "code", "--intent", "x", "--reviewer", "fake"], { env: { ...env, REVIEW_BUS_CONFIG: config }, encoding: "utf8", timeout: 60000 });
    const done = rb("submit", "--git", repo);
    const id = done.stderr.match(/rv_[0-9a-z]{26}/)?.[0];
    assert.ok(id, done.stderr);
    const e = new Engine(loadConfig(config));
    assertKept(e, e.store.load(id));
    // Any other file in that clone could still be a hidden one.
    const stopped = /nvm is a shallow clone .*so it cannot be told whether hidden_paths/;
    assert.match(rb("submit", path.join(tmp, "nvm/nvm.sh")).stderr, stopped);
    const { refuseHiddenFiles } = (await import(pathToFileURL(path.join(pkg, "dist/src/hidden.js")).href)) as typeof import("../src/hidden.js");
    const rules = loadConfig(config).hidden_paths;
    const own = path.join(pkg, "rubrics/code.md");
    assert.throws(() => refuseHiddenFiles([path.join(pkg, "package.json")], rules), stopped);
    // pnpm installs files as hard links; those are compared by content too.
    linkSync(own, path.join(tmp, "nvm-store.md"));
    refuseHiddenFiles([own], rules);
    // Somebody's own pack below the built-in rubrics is not one of them.
    put(pkg, { "rubrics/acme/contract.md": "A pack of one's own.\n" });
    assert.throws(() => refuseHiddenFiles([path.join(pkg, "rubrics/acme/contract.md")], rules), stopped);
    // A link among the built-in rubrics is not one of them either.
    symlinkSync(path.join(repo, "docs/internal/rubric.md"), path.join(pkg, "rubrics/linked.md"));
    assert.throws(() => refuseHiddenFiles([path.join(pkg, "rubrics/linked.md")], rules), stopped);
    symlinkSync(path.join(tmp, "nvm/nvm.sh"), path.join(pkg, "rubrics/elsewhere.md"));
    assert.throws(() => refuseHiddenFiles([path.join(pkg, "rubrics/elsewhere.md")], rules), stopped);
    // Also one that leads out of every repository: the link itself lies in the clone.
    put(tmp, { "nvm-pack/contract.md": "A pack of one's own.\n" });
    symlinkSync(path.join(tmp, "nvm-pack"), path.join(pkg, "rubrics/pack"));
    assert.throws(() => refuseHiddenFiles([path.join(pkg, "rubrics/pack/contract.md")], rules), stopped);
    // An entry that is known to be about the repository around the package counts as before.
    const about = [{ ...rules[0], folder: path.join(tmp, "nvm"), paths: ["versions"], first_commits: ["0".repeat(40)] }];
    assert.throws(() => refuseHiddenFiles([own], about), /lies under a path that hidden_paths/);
    // Grafts are not what a tool's installer leaves behind: someone rewrote that history.
    const grafts = path.join(tmp, "nvm/.git/info/grafts");
    mkdirSync(path.dirname(grafts), { recursive: true });
    writeFileSync(grafts, `${sh(path.join(tmp, "nvm"), "rev-parse", "HEAD").trim()}\n`);
    assert.throws(() => refuseHiddenFiles([own], rules), stopped);
    rmSync(grafts);
    refuseHiddenFiles([own], rules);
    // A rubrics folder that is a link leads to files that do not ship with review-bus.
    const moved = path.join(tmp, "nvm/papers");
    renameSync(path.join(pkg, "rubrics"), moved);
    symlinkSync(moved, path.join(pkg, "rubrics"));
    for (const file of [path.join(moved, "code.md"), own]) assert.throws(() => refuseHiddenFiles([file], rules), stopped, file);
  });
});
