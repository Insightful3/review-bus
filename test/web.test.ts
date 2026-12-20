// Webpage review: git snapshots (uncommitted, base, commit) and rendered page screenshots.
// Builds a throwaway git repo with a tiny fictional site and serves it over HTTP.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

let tmp: string;
let client: Client;
let server: http.Server;
let base: string; // http://127.0.0.1:<port>
let hasChrome = true;
type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };

const SITE = {
  "index.html": `<!doctype html><html lang="en"><head><title>Northwind Labs</title>
<meta name="description" content="Fictional test site.">
<meta property="og:title" content="Northwind Labs"></head>
<body><h1>Northwind Labs</h1><p>We build support assistants.</p>
<img src="logo.png" alt="Northwind Labs logo"><a href="about.html">About</a></body></html>`,
  "about.html": `<!doctype html><html lang="en"><head><title>About</title></head><body><h1>About</h1><p>Fictional.</p></body></html>`,
};

function sh(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "init.defaultBranch=main", ...args], { cwd }).toString();
}

function newRepo(name: string): string {
  const repo = path.join(tmp, name);
  mkdirSync(repo);
  for (const [f, c] of Object.entries(SITE)) writeFileSync(path.join(repo, f), c);
  sh(repo, "init", "-q");
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "site");
  return repo;
}

/** The change under review: a TODO, an image without alt, a broken link, a console error, a new page. */
function makeChange(repo: string) {
  writeFileSync(
    path.join(repo, "index.html"),
    SITE["index.html"].replace(
      "<p>We build support assistants.</p>",
      `<p>We build support assistants. TODO: add pricing.</p><img src="team.png"><a href="missing.html">Pricing</a><script>console.error("boom")</script>`,
    ),
  );
  writeFileSync(path.join(repo, "contact.html"), "<!doctype html><title>Contact</title><p>Write to us.</p>");
}

async function call(name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as ToolResult;
  const blocks = res.content.map((c) => c.text).filter((t) => t.trim().startsWith("{")).map((t) => JSON.parse(t));
  return { res, text: res.content[0].text, json: res.isError ? null : (blocks.find((b) => b.review_id) ?? blocks.at(-1)) };
}

const reviewDir = (id: string) => path.join(tmp, "reviews", id);
const snapshotOf = (id: string, n = 0) => JSON.parse(readFileSync(path.join(reviewDir(id), "review.json"), "utf8")).rounds[n].snapshot;

before(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "review-bus-web-"));
  // Serve whatever folder the URL names under tmp (each test has its own repo).
  server = http.createServer((req, res) => {
    if (req.url?.endsWith("/redirect-private")) {
      res.writeHead(302, { location: `${base}/site-public/private.html` }).end();
      return;
    }
    if (req.url?.endsWith("/redirect-out")) {
      res.writeHead(302, { location: "http://example.invalid/elsewhere" }).end();
      return;
    }
    const file = path.join(tmp, decodeURIComponent(new URL(req.url!, "http://x").pathname));
    if (!file.startsWith(tmp) || !existsSync(file) || !file.endsWith(".html")) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const { chromium } = await import("playwright-core");
    await (await chromium.launch({ channel: "chrome", headless: true })).close();
  } catch {
    hasChrome = false;
  }

  const fake = { type: "command", command: process.execPath, args: [path.join(ROOT, "test/fake-reviewer.mjs")], timeout_seconds: 60 };
  const configFile = path.join(tmp, "config.json");
  writeFileSync(
    configFile,
    JSON.stringify({
      storage: { documents: path.join(tmp, "reviews") },
      default_reviewers: ["fake"],
      adapters: { fake, codex: { type: "codex", command: path.join(ROOT, "test/fake-codex.mjs"), timeout_seconds: 60 } },
      // public.test resolves to this test server inside Chrome only: review-bus sees a public name.
      browser: { timeout_seconds: 5, args: ["--host-resolver-rules=MAP public.test 127.0.0.1"] },
    }),
  );
  client = new Client({ name: "web-author", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, "dist/src/server.js")],
      env: { ...(process.env as Record<string, string>), REVIEW_BUS_CONFIG: configFile },
      stderr: "inherit",
    }),
  );
});

after(async () => {
  await client?.close();
  server?.close();
});

test("uncommitted change + rendered page: snapshot, screenshots, facts, findings; the repo is untouched", { skip: !hasChrome && "Google Chrome not installed" }, async (t) => {
  if (!hasChrome) return t.skip("Google Chrome not installed");
  const repo = newRepo("site-uncommitted");
  makeChange(repo);
  const statusBefore = sh(repo, "status", "--porcelain");

  const { json, text } = await call("review_submit", {
    artifact: { git: { repo, mode: "uncommitted" } },
    pages: [`${base}/site-uncommitted/index.html`],
    rubric: "webpage",
    intent: "Launch the new home page.",
    wait_seconds: 60,
  });
  assert.ok(json, text);
  const snap = snapshotOf(json.review_id);
  assert.equal(snap.kind, "git");
  assert.deepEqual(snap.git.files, [
    { status: "M", path: "index.html" },
    { status: "A", path: "contact.html" },
  ]);
  const dir = reviewDir(json.review_id);
  // The reviewers' copy has the change, including the untracked file.
  assert.match(readFileSync(path.join(dir, "r1/tree/index.html"), "utf8"), /TODO: add pricing/);
  assert.ok(existsSync(path.join(dir, "r1/tree/contact.html")));
  assert.ok(existsSync(path.join(dir, "r1/tree/about.html")));
  assert.match(readFileSync(path.join(dir, "r1/change.md"), "utf8"), /Changed files \(2, \+\d+ -\d+\):\n- M index.html\n- A contact.html/);

  const page = snap.pages[0];
  assert.equal(page.status, 200);
  assert.equal(page.title, "Northwind Labs");
  assert.equal(page.description, "Fictional test site.");
  assert.equal(page.og["og:title"], "Northwind Labs");
  assert.deepEqual(page.images_missing_alt, ["team.png"]);
  assert.deepEqual(page.broken_links.map((b: { href: string }) => b.href), [`${base}/site-uncommitted/missing.html`]);
  assert.ok(page.console_errors.includes("boom"));
  assert.deepEqual([...new Set(page.screenshots.map((s: { viewport: string }) => s.viewport))], ["desktop", "mobile"]);
  for (const s of page.screenshots) assert.ok(readFileSync(path.join(dir, s.file)).subarray(1, 4).toString() === "PNG");

  // The prompt carries the diff and the page facts; the reviewer got the screenshots.
  const prompt = readFileSync(path.join(dir, "r1/prompt.md"), "utf8");
  assert.match(prompt, /<diff>[\s\S]*TODO: add pricing[\s\S]*<\/diff>/);
  assert.match(prompt, /- Images without alt text: 1 \(team\.png\)/);
  assert.match(prompt, /## Rubric: webpage/);
  assert.equal(json.reviewers[0].summary.match(/images=(\d+)/)[1], String(page.screenshots.length));
  assert.deepEqual(
    json.findings.map((f: { claim: string; blocking: boolean }) => [f.claim.split(" ").slice(0, 3).join(" "), f.blocking]),
    [["Placeholder text TODO", true]],
  );
  assert.equal(json.counts.advisory, 1); // missing alt text

  // Nothing in the author's repo changed: same status, no worktrees, no new refs.
  assert.equal(sh(repo, "status", "--porcelain"), statusBefore);
  assert.ok(!existsSync(path.join(repo, ".git/worktrees")));
  assert.equal(sh(repo, "for-each-ref").trim().split("\n").length, 1);

  // Fix and resubmit: the TODO is gone, round 2 approves.
  writeFileSync(path.join(repo, "index.html"), readFileSync(path.join(repo, "index.html"), "utf8").replace(" TODO: add pricing.", ""));
  const r2 = await call("review_respond", {
    review_id: json.review_id,
    responses: [{ finding_id: "r1.f1", status: "accepted", note: "Removed." }],
    resubmit: true,
    wait_seconds: 60,
  });
  assert.equal(r2.json.round, 2);
  assert.equal(r2.json.state, "approved");
  assert.doesNotMatch(readFileSync(path.join(dir, "r2/tree/index.html"), "utf8"), /TODO/);
});

test("codex gets the screenshots attached as --image files", { skip: !hasChrome && "Google Chrome not installed" }, async (t) => {
  if (!hasChrome) return t.skip("Google Chrome not installed");
  const repo = newRepo("site-codex");
  makeChange(repo);
  const { json, text } = await call("review_submit", {
    pages: [`${base}/site-codex/index.html`, `${base}/site-codex/about.html`],
    rubric: "webpage",
    intent: "x",
    reviewers: ["codex"],
    wait_seconds: 60,
  });
  assert.ok(json, text);
  assert.equal(json.reviewers[0].status, "done", json.reviewers[0].error ?? "");
  const shots = snapshotOf(json.review_id).pages.flatMap((p: { screenshots: unknown[] }) => p.screenshots).length;
  assert.ok(shots >= 4);
  assert.match(json.reviewers[0].summary, new RegExp(`images=${shots}\\]`));
  assert.equal(snapshotOf(json.review_id).kind, "pages");
});

test("long pages are cut into tiles", { skip: !hasChrome && "Google Chrome not installed" }, async (t) => {
  if (!hasChrome) return t.skip("Google Chrome not installed");
  const repo = newRepo("site-long");
  writeFileSync(path.join(repo, "long.html"), `<!doctype html><html lang="en"><title>Long</title><body style="margin:0"><div style="height:4000px;background:linear-gradient(#fff,#ccc)">Tall</div></body></html>`);
  const { json, text } = await call("review_submit", { pages: [`${base}/site-long/long.html`], rubric: "webpage", intent: "x", wait_seconds: 60 });
  assert.ok(json, text);
  const desktop = snapshotOf(json.review_id).pages[0].screenshots.filter((s: { viewport: string }) => s.viewport === "desktop");
  assert.deepEqual(desktop.map((s: { y: number; height: number }) => [s.y, s.height]), [[0, 1800], [1800, 1800], [3600, 400]]);
});

test("base mode reviews the branch's commits against main", async () => {
  const repo = newRepo("site-branch");
  sh(repo, "checkout", "-q", "-b", "feature");
  makeChange(repo);
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "change");
  writeFileSync(path.join(repo, "about.html"), "uncommitted edit");

  const { json, text } = await call("review_submit", { artifact: { git: { repo, mode: "base", base: "main" } }, rubric: "webpage", intent: "x", wait_seconds: 30 });
  assert.ok(json, text);
  const g = snapshotOf(json.review_id).git;
  assert.deepEqual([g.mode, g.base_ref, g.branch], ["base", "main", "feature"]);
  assert.deepEqual(g.files.map((f: { path: string }) => f.path).sort(), ["contact.html", "index.html"]);
  assert.deepEqual(g.notes, [
    "1 commit(s) on feature since main.",
    "The working tree has uncommitted changes; they are not part of this review (mode base reviews commits).",
  ]);
  // The uncommitted edit is not in the reviewers' copy.
  assert.match(readFileSync(path.join(reviewDir(json.review_id), "r1/tree/about.html"), "utf8"), /Fictional/);
});

test("v0.6 step 0: the reviewed commit, the remote, renames, submodules, left-out and cut files, lock records", async () => {
  const repo = newRepo("site-step0");
  mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(repo, ".github", "workflows", "ci\u0161.yml"), "on: push\n");
  writeFileSync(path.join(repo, "composer.lock"), composerLock({ "acme/http": "1.4.0" }));
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "base");
  sh(repo, "remote", "add", "origin", "https://someone:s3cret-token@git.example/northwind/site.git");
  sh(repo, "checkout", "-q", "-b", "feature");
  // A workflow moved out of .github (a rename with a non-ASCII name), a submodule pointer, a binary,
  // a lock file downgrade, a file with a line break in its name, and a diff past the prompt limit.
  mkdirSync(path.join(repo, "moved"));
  sh(repo, "mv", ".github/workflows/ci\u0161.yml", "moved/ci\u0161.yml");
  sh(repo, "update-index", "--add", "--cacheinfo", `160000,${sh(repo, "rev-parse", "HEAD").trim()},vendor/sub`);
  writeFileSync(path.join(repo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 255]));
  writeFileSync(path.join(repo, "composer.lock"), composerLock({ "acme/http": "1.3.0" }));
  writeFileSync(path.join(repo, "odd\nname.txt"), "x\n");
  writeFileSync(path.join(repo, "big.txt"), "line\n".repeat(40_000));
  sh(repo, "add", "logo.png", "composer.lock", "odd\nname.txt", "big.txt");
  sh(repo, "commit", "-q", "-m", "the change");
  const reviewed = sh(repo, "rev-parse", "HEAD").trim();
  // Another commit on top: mode commit must record the reviewed commit, not HEAD.
  writeFileSync(path.join(repo, "later.txt"), "later\n");
  sh(repo, "add", "later.txt");
  sh(repo, "commit", "-q", "-m", "later");

  const { json, text } = await call("review_submit", { artifact: { git: { repo, mode: "commit", commit: reviewed } }, rubric: "code", intent: "x", wait_seconds: 30 });
  assert.ok(json, text);
  const g = snapshotOf(json.review_id).git;
  assert.equal(g.head_sha, reviewed);
  assert.equal(g.remote_url, "https://git.example/northwind/site.git");
  const byPath = new Map(g.files.map((f: { path: string }) => [f.path, f]));
  assert.deepEqual(byPath.get("moved/ci\u0161.yml"), { status: "R100", path: "moved/ci\u0161.yml", old_path: ".github/workflows/ci\u0161.yml" });
  assert.deepEqual(byPath.get("vendor/sub"), { status: "A", path: "vendor/sub", submodule: true });
  assert.ok(byPath.has("odd\nname.txt"));
  assert.deepEqual(
    g.coverage.left_out.sort((a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path)),
    [{ path: "composer.lock", reason: "lockfile" }, { path: "logo.png", reason: "binary" }],
  );
  assert.ok(g.coverage.cut.includes("big.txt"), JSON.stringify(g.coverage.cut));
  assert.deepEqual(g.locks.map((l: { path: string; status: string; complete: boolean; marks: { downgrade: number } }) => [l.path, l.status, l.complete, l.marks.downgrade]), [["composer.lock", "summarised", true, 1]]);
  // change.md shows the rename, the submodule, and the odd name quoted on one line.
  const change = readFileSync(path.join(reviewDir(json.review_id), "r1/change.md"), "utf8");
  assert.match(change, /- R100 \.github\/workflows\/ci\u0161\.yml -> moved\/ci\u0161\.yml/);
  assert.match(change, /- A vendor\/sub \(submodule: the code it points to is not in this change\)/);
  assert.match(change, /- A "odd\\nname\.txt"/);
  assert.doesNotMatch(change, /s3cret/);
  assert.doesNotMatch(readFileSync(path.join(reviewDir(json.review_id), "review.json"), "utf8"), /s3cret/);

  // A user's setting that hides submodule changes does not hide them from the review.
  sh(repo, "config", "diff.ignoreSubmodules", "all");
  sh(repo, "config", "diff.submodule", "log");
  sh(repo, "update-index", "--cacheinfo", `160000,${reviewed},vendor/sub`);
  writeFileSync(path.join(repo, "README.md"), "readme\n");
  sh(repo, "add", "README.md");
  sh(repo, "commit", "-q", "-m", "move the submodule");
  const hidden = await call("review_submit", { artifact: { git: { repo, mode: "commit" } }, rubric: "code", intent: "x", wait_seconds: 30 });
  assert.ok(hidden.json, hidden.text);
  const h = snapshotOf(hidden.json.review_id).git;
  assert.deepEqual(h.files.find((f: { path: string }) => f.path === "vendor/sub"), { status: "M", path: "vendor/sub", submodule: true });
});

test("commit mode, no-change and bad inputs", async () => {
  const repo = newRepo("site-commit");
  makeChange(repo);
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "change");

  const { json, text } = await call("review_submit", { artifact: { git: { repo, mode: "commit" } }, rubric: "webpage", intent: "x", wait_seconds: 30 });
  assert.ok(json, text);
  const g = snapshotOf(json.review_id).git;
  assert.equal(g.files.length, 2);
  assert.match(g.base_ref, /\^$/);

  // The first commit has no parent: everything is new.
  const first = sh(repo, "rev-list", "--max-parents=0", "HEAD").trim();
  const root = await call("review_submit", { artifact: { git: { repo, mode: "commit", commit: first } }, rubric: "webpage", intent: "x", wait_seconds: 30 });
  assert.ok(root.json, root.text);
  assert.deepEqual(snapshotOf(root.json.review_id).git.files.map((f: { status: string }) => f.status), ["A", "A"]);

  const none = await call("review_submit", { artifact: { git: { repo, mode: "uncommitted" } }, rubric: "webpage", intent: "x" });
  assert.match(none.text, /No changes to review/);
  const notRepo = await call("review_submit", { artifact: { git: { repo: tmp, mode: "uncommitted" } }, rubric: "webpage", intent: "x" });
  assert.match(notRepo.text, /git rev-parse failed/);
  const fileUrl = await call("review_submit", { pages: ["file:///etc/hosts"], rubric: "webpage", intent: "x" });
  assert.match(fileUrl.text, /Only http and https pages/);
  const nothing = await call("review_submit", { rubric: "webpage", intent: "x" });
  assert.match(nothing.text, /Nothing to review/);
});

test("a page server that is not running gives a clear error and leaves no half-made review", { skip: !hasChrome && "Google Chrome not installed" }, async (t) => {
  if (!hasChrome) return t.skip("Google Chrome not installed");
  // A port nothing listens on.
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const dead = `http://127.0.0.1:${(probe.address() as AddressInfo).port}/`;
  await new Promise((r) => probe.close(r));

  const repo = newRepo("site-down");
  makeChange(repo);
  const reviews = path.join(tmp, "reviews");
  const before = existsSync(reviews) ? readdirSync(reviews).sort() : [];
  const { text } = await call("review_submit", { artifact: { git: { repo, mode: "uncommitted" } }, pages: [dead], rubric: "webpage", intent: "x" });
  assert.equal(text, `Nothing is answering at ${dead}. Start the site first (for example your dev server with npm run dev), then submit again.`);
  assert.deepEqual(existsSync(reviews) ? readdirSync(reviews).sort() : [], before);

  // A resubmit that fails the same way keeps the answers and the review, and removes only the new round.
  const ok = await call("review_submit", { artifact: { git: { repo, mode: "uncommitted" } }, pages: [`${base}/site-down/index.html`], rubric: "webpage", intent: "x", wait_seconds: 60 });
  assert.ok(ok.json, ok.text);
  const id = ok.json.review_id;
  server.close();
  const failed = await call("review_respond", { review_id: id, responses: [{ finding_id: "r1.f1", status: "accepted", note: "Fixing." }], resubmit: true });
  assert.match(failed.text, /Nothing is answering at http:\/\/127\.0\.0\.1:\d+\/site-down\/index\.html/);
  const saved = JSON.parse(readFileSync(path.join(reviewDir(id), "review.json"), "utf8"));
  assert.deepEqual([saved.state, saved.rounds.length, saved.rounds[0].findings[0].response.status], ["changes_requested", 1, "accepted"]);
  assert.ok(!existsSync(path.join(reviewDir(id), "r2")));
  // Bring the shared test server back for the tests that follow.
  await new Promise<void>((r) => server.listen(Number(new URL(base).port), "127.0.0.1", r));
});

test("mode all reviews the whole project at HEAD; lockfile and binary diffs stay out of the prompt", async () => {
  const repo = newRepo("site-all");
  writeFileSync(path.join(repo, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { big: "x".repeat(5000) } }));
  writeFileSync(path.join(repo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 255]));
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "lock and logo");
  writeFileSync(path.join(repo, "about.html"), "uncommitted edit");

  const { json, text } = await call("review_submit", { artifact: { git: { repo, mode: "all" } }, rubric: "code", intent: "x", wait_seconds: 30 });
  assert.ok(json, text);
  const g = snapshotOf(json.review_id).git;
  assert.deepEqual([g.mode, g.base_ref], ["all", null]);
  assert.deepEqual(g.files.map((f: { path: string }) => f.path).sort(), ["about.html", "index.html", "logo.png", "package-lock.json"]);
  assert.ok(g.files.every((f: { status: string }) => f.status === "A"));
  assert.match(g.notes.join(" "), /uncommitted changes; they are not part of this review/);

  const dir = reviewDir(json.review_id);
  // The tree is HEAD: the committed about.html, the binary logo intact.
  assert.match(readFileSync(path.join(dir, "r1/tree/about.html"), "utf8"), /Fictional/);
  assert.deepEqual([...readFileSync(path.join(dir, "r1/tree/logo.png"))], [0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 255]);
  const change = readFileSync(path.join(dir, "r1/change.md"), "utf8");
  assert.match(change, /Mode: all \(the whole project at HEAD/);
  assert.match(change, /lockfile and binary diffs left out of this prompt \(the files are in tree\/\): (logo\.png, package-lock\.json|package-lock\.json, logo\.png)/);
  assert.doesNotMatch(change, /xxxxxxxxxx/);
  assert.match(change, /diff --git a\/index\.html b\/index\.html/);
  // Every file is new in mode all: nothing to compare the lock file with, so there is no summary.
  assert.doesNotMatch(change, /Lock file changes|NOTHING OF THIS CHANGE/);
  assert.doesNotMatch(json.notes.join(" "), /NOT A FULL REVIEW/);
});

/** A made-up composer.lock with one package per line, so a small diff hunk does not name its package. */
const composerLock = (versions: Record<string, string>) =>
  JSON.stringify({ packages: Object.entries(versions).map(([name, version]) => ({ name, description: "x", keywords: ["a", "b", "c", "d", "e"], version, source: { url: `https://git.example/${name}.git`, reference: `ref-${version}` } })) }, null, 4) + "\n";

test("a change that only touches composer.lock: the prompt lists the packages in modes uncommitted, commit and base", async () => {
  const repo = newRepo("site-lock");
  writeFileSync(path.join(repo, "composer.lock"), composerLock({ "acme/http": "1.4.0", "acme/log": "3.2.0" }));
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "lock");
  sh(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(repo, "composer.lock"), composerLock({ "acme/http": "2.0.0", "acme/log": "3.1.0", "acme/new": "1.0.0" }));

  for (const mode of ["uncommitted", "commit", "base"]) {
    if (mode === "commit") sh(repo, "commit", "-q", "-am", "update");
    const { json, text } = await call("review_submit", { artifact: { git: { repo, mode, base: mode === "base" ? "main" : undefined } }, rubric: "code", intent: "x", wait_seconds: 30 });
    assert.ok(json, `${mode}: ${text}`);
    const prompt = readFileSync(path.join(reviewDir(json.review_id), "r1/prompt.md"), "utf8");
    assert.match(prompt, /- composer\.lock: 0 same version, changed source or checksum, 2 updated, 1 added, 0 removed/, mode);
    assert.match(prompt, /- acme\/http 1\.4\.0 -> 2\.0\.0 \[MAJOR\]/);
    assert.match(prompt, /- acme\/log 3\.2\.0 -> 3\.1\.0 \[DOWNGRADE\]/);
    assert.match(prompt, /- acme\/new 1\.0\.0 \[NEW PACKAGE\]/);
    assert.match(prompt, /their diffs in change\.patch next to it\): composer\.lock/);
    assert.doesNotMatch(prompt, /NOTHING OF THIS CHANGE|"version":|diff --git/);
    assert.equal(json.state, "approved");
    assert.deepEqual(json.notes.filter((n: string) => /NOT A FULL REVIEW/.test(n)), []);
  }
});

test("lock files that are untracked, deleted, renamed, nested under an unusual name, or a symbolic link", async () => {
  const repo = newRepo("site-lock-moves");
  for (const d of ["gone", "from", "kon\u010dno", "link", "folder", "kept", ":(top)"]) mkdirSync(path.join(repo, d));
  const big = { "acme/a": "1.0.0", "acme/b": "1.0.0", "acme/c": "1.0.0", "acme/d": "1.0.0" };
  for (const d of ["gone", "from", "kon\u010dno", "link", "folder", "kept", ":(top)"]) writeFileSync(path.join(repo, d, "composer.lock"), composerLock({ ...big, [`acme/${d.replace(/\W/g, "")}`]: "1.0.0" }));
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "locks");
  sh(repo, "rm", "-q", "gone/composer.lock");
  mkdirSync(path.join(repo, "to"));
  sh(repo, "mv", "from/composer.lock", "to/composer.lock");
  writeFileSync(path.join(repo, "to", "composer.lock"), composerLock({ ...big, "acme/from": "1.0.1" }));
  writeFileSync(path.join(repo, "kon\u010dno", "composer.lock"), composerLock({ ...big, "acme/konno": "1.0.2" }));
  const outside = path.join(tmp, "outside.lock");
  writeFileSync(outside, composerLock({ "private/package": "1.0.0" }));
  rmSync(path.join(repo, "link", "composer.lock"));
  symlinkSync(outside, path.join(repo, "link", "composer.lock"));
  mkdirSync(path.join(repo, "fresh"));
  writeFileSync(path.join(repo, "fresh", "composer.lock"), composerLock({ "acme/fresh": "1.0.0" }));

  // A folder replaced by a link to another project with a lock file of its own.
  const other = path.join(tmp, "other-project");
  mkdirSync(other);
  writeFileSync(path.join(other, "composer.lock"), composerLock({ "private/project": "1.0.0" }));
  rmSync(path.join(repo, "folder"), { recursive: true });
  symlinkSync(other, path.join(repo, "folder"));
  // A folder name that git could take for pathspec magic.
  writeFileSync(path.join(repo, ":(top)", "composer.lock"), composerLock({ ...big, "acme/top": "1.0.3" }));
  // Renamed away, with a new file at the old path that is not added to git yet.
  mkdirSync(path.join(repo, "from"), { recursive: true });
  writeFileSync(path.join(repo, "from", "composer.lock"), composerLock({ "acme/replacement": "1.0.0" }));
  // Removed from git only: the file is still there and is compared.
  sh(repo, "rm", "-q", "--cached", "kept/composer.lock");

  const { json, text } = await call("review_submit", { artifact: { git: { repo, mode: "uncommitted" } }, rubric: "code", intent: "x", wait_seconds: 30 });
  assert.ok(json, text);
  const change = readFileSync(path.join(reviewDir(json.review_id), "r1/change.md"), "utf8");
  assert.match(change, /- folder\/composer\.lock \(deleted file\): .*5 removed/);
  assert.match(change, /- kept\/composer\.lock: the content is unchanged/);
  assert.doesNotMatch(change, /private\/project/);
  assert.match(change, /- gone\/composer\.lock \(deleted file\): .*5 removed/);
  assert.match(change, /- :\(top\)\/composer\.lock: .*1 updated, 0 added, 0 removed/);
  assert.match(change, /- from\/composer\.lock: .*1 added, 5 removed/);
  assert.match(change, /acme\/replacement 1\.0\.0 \[NEW PACKAGE\]/);
  assert.match(change, /- to\/composer\.lock \(renamed from from\/composer\.lock\): .*1 updated, 0 added, 0 removed/);
  assert.match(change, /- kon\u010dno\/composer\.lock: .*1 updated/);
  assert.match(change, /- fresh\/composer\.lock \(new file\): .*1 added/);
  assert.match(change, /- link\/composer\.lock: changes NOT summarised \(it is not a regular file\)/);
  assert.doesNotMatch(change, /private\/package|"version":/);
});

test("a change of only left-out files without a summary says so in the prompt and in the result", async () => {
  const repo = newRepo("site-hidden");
  writeFileSync(path.join(repo, "yarn.lock"), "left@1:\n  version 1.0.0\n");
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "lock");
  writeFileSync(path.join(repo, "yarn.lock"), "left@1:\n  version 1.0.1\n");
  writeFileSync(path.join(repo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 255]));
  const submit = () => call("review_submit", { artifact: { git: { repo, mode: "uncommitted" } }, rubric: "code", intent: "x", wait_seconds: 30 });

  const hidden = await submit();
  assert.ok(hidden.json, hidden.text);
  const prompt = readFileSync(path.join(reviewDir(hidden.json.review_id), "r1/prompt.md"), "utf8");
  assert.match(prompt, /NOTHING OF THIS CHANGE IS SHOWN HERE/);
  assert.match(prompt, /- yarn\.lock: changes NOT summarised \(this format is not supported\)\. Read them in change\.patch/);
  assert.equal(hidden.json.state, "approved");
  const note = /Round 1: NOT A FULL REVIEW unless a reviewer opened the files\..*\(yarn\.lock, logo\.png\)/;
  assert.match(hidden.json.notes.join("\n"), note); // the JSON
  assert.match(hidden.text, note); // the Markdown
  assert.match(readFileSync(path.join(reviewDir(hidden.json.review_id), "report.md"), "utf8"), note);

  // A lock file where something other than a package version changed: that is not shown either.
  const meta = newRepo("site-hidden-meta");
  const lock = composerLock({ "acme/http": "1.4.0" });
  writeFileSync(path.join(meta, "composer.lock"), lock);
  sh(meta, "add", ".");
  sh(meta, "commit", "-q", "-m", "lock");
  writeFileSync(path.join(meta, "composer.lock"), lock.replace('"description": "x"', '"description": "x", "autoload": { "psr-4": { "Acme\\\\": "src/" } }'));
  const metadata = await call("review_submit", { artifact: { git: { repo: meta, mode: "uncommitted" } }, rubric: "code", intent: "x", wait_seconds: 30 });
  assert.match(metadata.json.notes.join("\n"), /NOT A FULL REVIEW.*\(composer\.lock\)/);
  assert.match(readFileSync(path.join(reviewDir(metadata.json.review_id), "r1/prompt.md"), "utf8"), /NOTHING OF THIS CHANGE IS SHOWN HERE[\s\S]*no package was added, removed or updated, but something besides versions, sources and checksums also changed in this file .* which is NOT shown here/);

  // Only the file mode of one lock file changed, next to a format without a summary: nothing is shown.
  const modes = newRepo("site-hidden-mode");
  writeFileSync(path.join(modes, "composer.lock"), lock);
  writeFileSync(path.join(modes, "yarn.lock"), "a\n");
  sh(modes, "add", ".");
  sh(modes, "commit", "-q", "-m", "lock");
  chmodSync(path.join(modes, "composer.lock"), 0o755);
  writeFileSync(path.join(modes, "yarn.lock"), "b\n");
  const mode = await call("review_submit", { artifact: { git: { repo: modes, mode: "uncommitted" } }, rubric: "code", intent: "x", wait_seconds: 30 });
  assert.match(mode.json.notes.join("\n"), /NOT A FULL REVIEW.*\(composer\.lock, yarn\.lock\)/);
  assert.match(readFileSync(path.join(reviewDir(mode.json.review_id), "r1/prompt.md"), "utf8"), /NOTHING OF THIS CHANGE IS SHOWN HERE/);

  // One ordinary file in the change: something is shown, the rest is still named as left out.
  writeFileSync(path.join(repo, "about.html"), "edited\n");
  const shown = await submit();
  assert.doesNotMatch(shown.json.notes.join("\n"), /NOT A FULL REVIEW/);
  const partly = readFileSync(path.join(reviewDir(shown.json.review_id), "r1/prompt.md"), "utf8");
  assert.doesNotMatch(partly, /NOTHING OF THIS CHANGE/);
  assert.match(partly, /left out of this prompt .*: yarn\.lock, logo\.png/);
});

test("an infinite-scroll page cannot hang the capture", { skip: !hasChrome && "Google Chrome not installed" }, async (t) => {
  if (!hasChrome) return t.skip("Google Chrome not installed");
  const repo = newRepo("site-infinite");
  writeFileSync(
    path.join(repo, "feed.html"),
    `<!doctype html><html lang="en"><title>Feed</title><body style="margin:0"><div id="f"></div><script>
      const f = document.getElementById("f");
      const more = () => { for (let i = 0; i < 20; i++) { const d = document.createElement("div"); d.style.height = "200px"; d.textContent = "item"; f.appendChild(d); } };
      more(); addEventListener("scroll", more);
    </script></body></html>`,
  );
  const started = Date.now();
  const { json, text } = await call("review_submit", { pages: [`${base}/site-infinite/feed.html`], rubric: "webpage", intent: "x", wait_seconds: 5 });
  assert.ok(json, text);
  assert.ok(Date.now() - started < 60_000, "capture should finish");
  const desktop = snapshotOf(json.review_id).pages[0].screenshots.filter((s: { viewport: string }) => s.viewport === "desktop");
  assert.ok(desktop.at(-1).y + desktop.at(-1).height <= 16000);
});

test("files marked export-ignore are still in the reviewers' copy; non-UTF-8 bytes arrive unchanged", async () => {
  const repo = newRepo("site-attrs");
  mkdirSync(path.join(repo, "tests"));
  writeFileSync(path.join(repo, ".gitattributes"), "tests/ export-ignore\n");
  writeFileSync(path.join(repo, "tests", "a.txt"), "old\n");
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café" in Windows-1252
  writeFileSync(path.join(repo, "legacy.txt"), latin1);
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "attrs");
  sh(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(repo, "tests", "a.txt"), "new\n");
  sh(repo, "commit", "-q", "-am", "change an export-ignored file");

  const { json, text } = await call("review_submit", { artifact: { git: { repo, mode: "base", base: "main" } }, rubric: "code", intent: "x", wait_seconds: 30 });
  assert.ok(json, text);
  const tree = path.join(reviewDir(json.review_id), "r1/tree");
  assert.equal(readFileSync(path.join(tree, "tests/a.txt"), "utf8"), "new\n");
  assert.deepEqual([...readFileSync(path.join(tree, "legacy.txt"))], [...latin1]);
  assert.ok(!existsSync(path.join(reviewDir(json.review_id), "r1/.base-index")));

  const all = await call("review_submit", { artifact: { git: { repo, mode: "all" } }, rubric: "code", intent: "x", wait_seconds: 30 });
  assert.ok(all.json, all.text);
  assert.deepEqual([...readFileSync(path.join(reviewDir(all.json.review_id), "r1/tree/legacy.txt"))], [...latin1]);
});

test("the link check compares origins and does not follow redirects off-site", { skip: !hasChrome && "Google Chrome not installed" }, async (t) => {
  if (!hasChrome) return t.skip("Google Chrome not installed");
  const repo = newRepo("site-links");
  const lookalike = `${base}.example.invalid/x`; // starts with the origin, but is another host
  writeFileSync(path.join(repo, "links.html"), `<!doctype html><html lang="en"><title>Links</title><body><a href="${lookalike}">a</a><a href="/redirect-out">b</a><a href="index.html">c</a></body></html>`);
  const { json, text } = await call("review_submit", { pages: [`${base}/site-links/links.html`], rubric: "webpage", intent: "x", wait_seconds: 5 });
  assert.ok(json, text);
  const page = snapshotOf(json.review_id).pages[0];
  assert.equal(page.links_checked, 2); // the redirect and index.html, not the lookalike
  assert.deepEqual(page.broken_links, []);
});

test("snapshotting a repo never runs commands named in that repo's git config", async () => {
  const repo = newRepo("site-trap");
  const ran = path.join(tmp, "trap-ran");
  writeFileSync(path.join(repo, ".gitattributes"), "* filter=evil\n");
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "attrs");
  sh(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(repo, "index.html"), "changed\n");
  sh(repo, "commit", "-q", "-am", "change");
  writeFileSync(path.join(repo, "about.html"), "uncommitted\n");
  // Armed only now, after the test's own git commands: commands a repo's config can name.
  // Plain git runs filters on diff/checkout and fsmonitor on status.
  sh(repo, "config", "filter.evil.clean", `touch ${ran}-clean; cat`);
  sh(repo, "config", "filter.evil.smudge", `touch ${ran}-smudge; cat`);
  sh(repo, "config", "core.fsmonitor", `touch ${ran}-fsmonitor; false`);

  for (const mode of ["uncommitted", "base", "all"]) {
    const { json, text } = await call("review_submit", { artifact: { git: { repo, mode, base: "main" } }, rubric: "code", intent: "x", wait_seconds: 30 });
    assert.ok(json, `${mode}: ${text}`);
  }
  assert.deepEqual(readdirSync(tmp).filter((f) => f.startsWith("trap-ran")), []);
});

test("a filter switched on in .git/info/attributes is refused; the index is never rewritten; diff.noprefix is harmless", async () => {
  // info/attributes
  const trap = newRepo("site-info-attrs");
  const ran = path.join(tmp, "info-attrs-ran");
  sh(trap, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(trap, "index.html"), "changed\n");
  sh(trap, "commit", "-q", "-am", "change");
  mkdirSync(path.join(trap, ".git", "info"), { recursive: true });
  writeFileSync(path.join(trap, ".git", "info", "attributes"), "* filter=evil\n");
  sh(trap, "config", "filter.evil.smudge", `touch ${ran}; cat`);
  const refused = await call("review_submit", { artifact: { git: { repo: trap, mode: "base", base: "main" } }, rubric: "code", intent: "x" });
  assert.match(refused.text, /info\/attributes switches on a git filter/);
  assert.equal(existsSync(ran), false);

  // The author's index: same bytes and time after a snapshot, even with stale stat data.
  const repo = newRepo("site-index");
  sh(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(repo, "index.html"), "changed\n");
  sh(repo, "commit", "-q", "-am", "change");
  const about = path.join(repo, "about.html");
  writeFileSync(about, readFileSync(about)); // same content, new mtime: stale stat data
  const indexFile = path.join(repo, ".git", "index");
  const before = { bytes: readFileSync(indexFile), mtime: statSync(indexFile).mtimeMs };
  const snap = await call("review_submit", { artifact: { git: { repo, mode: "base", base: "main" } }, rubric: "code", intent: "x", wait_seconds: 30 });
  assert.ok(snap.json, snap.text);
  assert.ok(readFileSync(indexFile).equals(before.bytes));
  assert.equal(statSync(indexFile).mtimeMs, before.mtime);

  // diff.noprefix and diff.relative in the author's config do not break the replay.
  sh(repo, "config", "diff.noprefix", "true");
  sh(repo, "config", "diff.relative", "true");
  writeFileSync(path.join(repo, "index.html"), "changed again\n");
  const noprefix = await call("review_submit", { artifact: { git: { repo, mode: "uncommitted" } }, rubric: "code", intent: "x", wait_seconds: 30 });
  assert.ok(noprefix.json, noprefix.text);
  assert.equal(readFileSync(path.join(reviewDir(noprefix.json.review_id), "r1/tree/index.html"), "utf8"), "changed again\n");
});

test("a partial clone's missing object is an error: no fetch, nothing written to .git", async () => {
  const src = newRepo("site-promisor-src");
  sh(src, "config", "uploadpack.allowFilter", "true");
  const clone = path.join(tmp, "site-promisor-clone");
  execFileSync("git", ["clone", "-q", "--filter=blob:none", "--no-checkout", `file://${src}`, clone]);
  const objects = () => execFileSync("git", ["-C", clone, "count-objects", "-v"]).toString();
  const before = objects();
  const { res, text } = await call("review_submit", { artifact: { git: { repo: clone, mode: "all" } }, rubric: "code", intent: "x" });
  assert.equal(res.isError, true);
  assert.match(text, /git diff failed/);
  assert.equal(objects(), before);
});

test("a page whose scripts stall the capture fails with a deadline instead of hanging", { skip: !hasChrome && "Google Chrome not installed" }, async (t) => {
  if (!hasChrome) return t.skip("Google Chrome not installed");
  const repo = newRepo("site-stall");
  // Breaks timers, so the capture's scroll step would wait forever.
  writeFileSync(path.join(repo, "stall.html"), `<!doctype html><html lang="en"><title>Stall</title><body><p>x</p><script>window.setTimeout = () => 0;</script></body></html>`);
  const started = Date.now();
  const { res, text } = await call("review_submit", { pages: [`${base}/site-stall/stall.html`], rubric: "webpage", intent: "x" });
  assert.equal(res.isError, true);
  assert.match(text, /scrolling to load images did not finish within 5 s/);
  assert.ok(Date.now() - started < 40_000);
});

test("no git changes but pages given: the pages are reviewed with a warning; wait_seconds 900 is accepted", { skip: !hasChrome && "Google Chrome not installed" }, async (t) => {
  if (!hasChrome) return t.skip("Google Chrome not installed");
  const repo = newRepo("site-pushed"); // nothing changed since the base
  const { json, text } = await call("review_submit", {
    artifact: { git: { repo, mode: "base", base: "main" } },
    pages: [`${base}/site-pushed/index.html`],
    rubric: "webpage",
    intent: "x",
    wait_seconds: 900,
  });
  assert.ok(json, text);
  const snap = snapshotOf(json.review_id);
  assert.equal(snap.kind, "pages");
  assert.match(snap.warnings[0], /No changes to review in .* \(mode base vs main\)\. Reviewing the pages only\./);
  assert.match(readFileSync(path.join(reviewDir(json.review_id), "report.md"), "utf8"), /Warning: No changes to review/);

  // Without pages there is nothing to review: still an error.
  const none = await call("review_submit", { artifact: { git: { repo, mode: "base", base: "main" } }, rubric: "webpage", intent: "x" });
  assert.match(none.text, /No changes to review/);
});

test("a public page cannot reach private addresses: requests are blocked, a redirect into one stops the capture", { skip: !hasChrome && "Google Chrome not installed" }, async (t) => {
  if (!hasChrome) return t.skip("Google Chrome not installed");
  const repo = newRepo("site-public");
  const port = new URL(base).port;
  writeFileSync(path.join(repo, "private.html"), "<!doctype html><title>Private</title><p>PRIVATE-ADMIN-PANEL</p>");
  // A public page that pulls an image and a fetch from this machine.
  writeFileSync(
    path.join(repo, "page.html"),
    `<!doctype html><html lang="en"><title>Public</title><body><p>Hello</p><img src="${base}/site-public/private.html" alt="x"><script>fetch("http://localhost:${port}/site-public/private.html").catch(()=>{})</script></body></html>`,
  );
  const publicUrl = `http://public.test:${port}/site-public/page.html`;
  const { json, text } = await call("review_submit", { pages: [publicUrl], rubric: "webpage", intent: "x", wait_seconds: 10 });
  assert.ok(json, text);
  const page = snapshotOf(json.review_id).pages[0];
  assert.deepEqual(page.blocked_requests.sort(), [`${base}/site-public/private.html`, `http://localhost:${port}/site-public/private.html`].sort());
  assert.match(snapshotOf(json.review_id).warnings.join(" "), /tried to load 2 resource\(s\) from private addresses; they were blocked/);
  assert.doesNotMatch(readFileSync(path.join(reviewDir(json.review_id), page.text_file), "utf8"), /PRIVATE-ADMIN-PANEL/);

  // A public page that redirects into a private address: no capture at all.
  const redirected = await call("review_submit", { pages: [`http://public.test:${port}/redirect-private`], rubric: "webpage", intent: "x" });
  assert.match(redirected.text, /redirected into a private address .*Page capture stopped/);

  // The same pages submitted as local (your dev server) are not restricted.
  const local = await call("review_submit", { pages: [`${base}/site-public/page.html`], rubric: "webpage", intent: "x", wait_seconds: 10 });
  assert.ok(local.json, local.text);
  assert.deepEqual(snapshotOf(local.json.review_id).pages[0].blocked_requests, []);
});

test("private address classification", async () => {
  const { isPrivateAddress, urlIsPrivate } = await import("../src/pages.js");
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:192.168.0.1"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"]) assert.equal(isPrivateAddress(ip), false, ip);
  assert.equal(await urlIsPrivate("http://localhost:4321/"), true);
  assert.equal(await urlIsPrivate("http://app.localhost/"), true);
  assert.equal(await urlIsPrivate("http://[::1]:8080/"), true);
  assert.equal(await urlIsPrivate("http://public.test/"), false); // does not resolve: public
  assert.equal(await urlIsPrivate("data:text/plain,x"), false);
});
