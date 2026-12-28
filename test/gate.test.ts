// The merge gate (v0.6 step 1): decide() on its own, and the whole gate on a made-up repository
// reviewed by two fake reviewers from different vendors. Shadow mode by default.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { approvedClean, closedAt, decide, globMatch, history, openBlockers, openHighAdvisories, prReviews, readOutcomes, stateAt, type GateFacts } from "../src/gate.js";
import { countLines, pullRequestRange, repoIdentity } from "../src/git.js";
import { decisionsOf, gateReadable } from "../src/engine.js";
import type { Review } from "../src/types.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
type Policy = Parameters<typeof decide>[1];
const POLICY: Policy = { mode: "shadow", threshold: 75, weights: { evidence: 40, scope: 20, blast_radius: 25, track_record: 15 }, rubrics: ["code"], min_reviewers: 1, always_person: [], always_person_packages: [], path_rules: [], criteria: [] };
const facts = (over: Partial<GateFacts> = {}): GateFacts => ({
  stops: [],
  rubric: "code",
  paths: ["src/app.ts"],
  lock_jumps: {},
  lines: 40,
  files: 1,
  lock_packages: {},
  packages: 0,
  reviewers: 2,
  reviewer_vendors: 2,
  rounds: 1,
  open_high: 0,
  track: { n: 4, approved: 4, blocking_per_round: 0 },
  ...over,
});

test("decide: the design's two worked examples", () => {
  const a = decide(facts(), POLICY);
  assert.deepEqual([a.answer, a.score], ["pass", 84.1]);
  assert.deepEqual(a.criteria.map((c) => [c.name, c.score, c.weight]), [
    ["review evidence", 90, 40],
    ["change scope", 100, 20],
    ["blast radius", 70, 25],
    ["author track record", 50, 6],
  ]);
  const b = decide(facts({ rounds: 3, lines: 600, paths: ["src/app.ts", "composer.lock"], lock_jumps: { "composer.lock": true } }), POLICY);
  assert.deepEqual([b.answer, b.score], ["person", 45.6]);
});

test("decide: the threshold is inclusive; hard stops win over any score; config can only add stops", () => {
  // Track record of 10 approved reviews: full weight, score 100.
  const strong = facts({ track: { n: 10, approved: 10, blocking_per_round: 0 } });
  const exact = decide(strong, { ...POLICY, threshold: decide(strong, POLICY).score! });
  assert.equal(exact.answer, "pass");
  assert.equal(decide(strong, { ...POLICY, threshold: decide(strong, POLICY).score! + 0.1 }).answer, "person");
  assert.equal(decide(facts({ stops: ["the review is escalated, not approved"] }), POLICY).answer, "person");
  // Always-person paths, built in and from the config, on either side of a rename.
  assert.match(decide(facts({ paths: ["moved/ci.yml", ".github/workflows/ci.yml"] }), POLICY).stops.join(), /\.github\/workflows\/ci\.yml is on the always-person list/);
  assert.match(decide(facts({ paths: ["app/db/migrations/0001.sql"] }), POLICY).stops.join(), /always-person/);
  assert.equal(decide(facts({ paths: ["src/billing/charge.ts"] }), { ...POLICY, always_person: ["src/billing/"] }).answer, "person");
  // Risk 100 is a stop, not a low score; a rubric off the list is a stop.
  assert.match(decide(facts(), { ...POLICY, path_rules: [{ pattern: "src/**", risk: 100 }] }).stops.join(), /src\/app\.ts has risk 100/);
  assert.match(decide(facts({ rubric: "proposal" }), POLICY).stops.join(), /rubric proposal is not on the gate's list/);
  // Own criteria count; docs and tests are risk 0.
  const own = decide(facts({ paths: ["docs/guide.md"] }), { ...POLICY, criteria: [{ name: "size", weight: 20, paths: [], size: [{ max_lines: 10, score: 100 }, { max_lines: 100, score: 40 }] }] });
  assert.deepEqual(own.criteria.map((c) => [c.name, c.score]).slice(-2), [["author track record", 50], ["size", 40]]);
  assert.equal(own.criteria.find((c) => c.name === "blast radius")?.score, 100);
});

test("decide: the exact average is compared, not the rounded one; risk 100 anywhere stops; lock files take configured risks", () => {
  // 90x40 + 85x20 + 30x25 + 96.5x15 = 7497.5 / 100 = 74.975: shown as 75, below the threshold.
  const edge = decide(facts({ lines: 100, paths: ["src/core/x.ts"], track: { n: 10, approved: 10, blocking_per_round: 0.7 } }), { ...POLICY, path_rules: [{ pattern: "src/core/**", risk: 70 }] });
  assert.deepEqual([edge.score, edge.answer], [75, "person"]);
  // A broad rule first does not hide a narrower risk-100 rule, in either order.
  for (const rules of [[{ pattern: "src/**", risk: 20 }, { pattern: "src/app.ts", risk: 100 }], [{ pattern: "src/app.ts", risk: 100 }, { pattern: "src/**", risk: 20 }]]) {
    assert.match(decide(facts(), { ...POLICY, path_rules: rules }).stops.join(), /src\/app\.ts has risk 100/);
  }
  // A lock file the owner protects: a stop, not the built-in 50.
  assert.match(decide(facts({ paths: ["package-lock.json"] }), { ...POLICY, path_rules: [{ pattern: "package-lock.json", risk: 100 }] }).stops.join(), /package-lock\.json has risk 100/);
  assert.equal(decide(facts({ paths: ["package-lock.json"] }), { ...POLICY, path_rules: [{ pattern: "package-lock.json", risk: 80 }] }).criteria.find((c) => c.name === "blast radius")?.score, 20);
});

test("decide: one reviewer is enough by default and scores less; a second counts from another vendor; min_reviewers can ask for more", () => {
  const one = { reviewers: 1, reviewer_vendors: 1 };
  const answer = (over: Partial<GateFacts>, policy: Policy = POLICY) => {
    const a = decide(facts(over), policy);
    return [a.answer, a.score];
  };
  // A small code change, first round and second.
  assert.deepEqual(answer(one), ["pass", 79.7]);
  assert.deepEqual(answer({ ...one, rounds: 2 }), ["person", 73.1]);
  // A lock file update of an author without a record: 5 packages, and 6.
  const lock = (n: number) => ({ ...one, lines: 0, packages: n, paths: ["composer.lock"], lock_packages: { "composer.lock": Array.from({ length: n }, (_, i) => `acme/p${i}`) }, track: { n: 0, approved: 0, blocking_per_round: 0 } });
  assert.deepEqual([answer(lock(5)), answer(lock(6))], [["pass", 75.9], ["person", 72.4]]);
  const evidence = (reviewers: number, reviewer_vendors: number) => decide(facts({ reviewers, reviewer_vendors }), POLICY).criteria[0].score;
  assert.deepEqual([evidence(1, 1), evidence(2, 1), evidence(3, 1), evidence(2, 2), evidence(3, 2)], [80, 80, 80, 90, 100]);

  const stops = (over: Partial<GateFacts>, min_reviewers: number) => decide(facts(over), { ...POLICY, min_reviewers }).stops.join("\n");
  assert.match(stops({ reviewers: 0, reviewer_vendors: 0 }, 1), /had 0 approving reviewer\(s\) that count; at least 1 needed/);
  assert.match(stops(one, 2), /had 1 approving reviewer\(s\) that count; at least 2 needed/);
  assert.match(stops({ reviewers: 2, reviewer_vendors: 1 }, 2), /not from at least two vendors/);
  assert.equal(stops({}, 2), "");
  assert.match(stops({}, 3), /at least 3 needed/);
});

test("decide: a package changed in a lock file counts as 10 lines; listed packages always need a person", () => {
  const scope = (over: Partial<GateFacts>, policy: Policy = POLICY) => decide(facts(over), policy).criteria.find((c) => c.name === "change scope")!;
  const lock = (n: number, lines = 0): Partial<GateFacts> => ({ lines, packages: n, paths: ["composer.lock"], lock_packages: { "composer.lock": Array.from({ length: n }, (_, i) => `acme/p${i}`) } });
  assert.deepEqual([5, 6, 20, 21, 50, 51, 100, 101].map((n) => scope(lock(n)).score), [100, 85, 85, 60, 60, 35, 35, 10]);
  assert.equal(scope(lock(5, 1)).score, 85); // with the lines of the other files
  assert.match(scope(lock(2, 3)).reasons, /3 line\(s\) in 1 file\(s\), and 2 package\(s\) in lock files at 10 lines each/);
  // Own size rules see the same size.
  const own = decide(facts(lock(3)), { ...POLICY, criteria: [{ name: "small", weight: 10, paths: [], size: [{ max_lines: 29, score: 100 }, { max_lines: 30, score: 40 }] }] });
  assert.equal(own.criteria.at(-1)?.score, 40);

  const stops = (names: string[], rules: string[]) => decide(facts({ lock_packages: { "app/composer.lock": names }, packages: names.length }), { ...POLICY, always_person_packages: rules }).stops.join("\n");
  assert.match(stops(["laravel/fortify", "acme/log"], ["laravel/fortify"]), /app\/composer\.lock changes 1 package name\(s\) on the always-person list: laravel\/fortify \(laravel\/fortify\)/);
  assert.match(stops(["Laravel/Fortify"], ["laravel/*"]), /Laravel\/Fortify \(laravel\/\*\)/);
  assert.match(stops(["@paddle/paddle-js"], ["@Paddle/*"]), /always-person list/);
  assert.equal(stops(["acme/log", "fortify"], ["laravel/fortify", "@paddle/*"]), "");
  assert.equal(stops(["laravel/fortify"], []), "");
  // Names come from the file: shown cleaned, and only the first ten.
  assert.match(stops(["pay\n<b>now"], ["pay**"]), /pay\?\?b\?now \(pay\*\*\)$/);
  assert.match(stops(Array.from({ length: 12 }, (_, i) => `pay/${i}`), ["pay/*"]), /12 package name\(s\).*pay\/9 \(pay\/\*\), \.\.\.$/);
});

/** A minimal review for the history rules; only what they read. */
function fake(id: string, over: Partial<Review> = {}): Review {
  return { id, kind: "document", created_at: "2026-12-20T10:00:00Z", updated_at: "2026-12-20T10:00:00Z", state: "approved", request: { rubric: "code", stage: "pre-merge" } as never, author: { client: "claude-code", vendor: "anthropic", vendor_source: "client" }, notes: [], rubric_meta: {}, rounds: [], history: [], ...over } as Review;
}
const rnd = (n: number, findings: object[], done = true) => ({ n, started_at: "", finished_at: done ? "x" : null, snapshot: {} as never, reviewers: [{ status: done ? "done" : "failed" }] as never, findings: findings as never });

test("blockers: over-limit stays open across rounds; an accepted fix needs a completed re-review; a sign-off clears", () => {
  const overLimit = { finding_id: "r1.f6", blocking: false, over_limit: true, response: null };
  assert.match(openBlockers(fake("rv_a", { rounds: [rnd(1, [overLimit]), rnd(2, [])] })).join(), /r1\.f6 is open/);
  const accepted = { finding_id: "r1.f1", blocking: true, response: { status: "accepted" } };
  // The re-review failed (or was canceled): the fix was never checked.
  assert.match(openBlockers(fake("rv_b", { rounds: [{ ...rnd(1, [accepted]), snapshot: { git: { head_sha: "aaa" } } as never }, rnd(2, [], false)] })).join(), /accepted, but no completed round of this pull request re-reviewed the fix/);
  assert.deepEqual(openBlockers(fake("rv_c", { rounds: [{ ...rnd(1, [accepted]), snapshot: { git: { head_sha: "aaa" } } as never }, rnd(2, [])] })), []);
  assert.deepEqual(openBlockers(fake("rv_d", { rounds: [rnd(1, [overLimit])], signoff: { by: "p", note: "", at: "", from_state: "escalated" } })), []);
  // A carried decision from before 0.6 (no flags) counts as blocking.
  assert.match(openBlockers(fake("rv_e", { request: { rubric: "code", inherited: [{ ref: "rv_old/r1.f1", status: "deferred" }] } as never })).join(), /rv_old\/r1\.f1 \(carried\) was deferred/);
});

test("carried decisions: only what blocked, or was over the limit, still stops; the same after two follows", () => {
  const point = (id: string, over: object) => ({ finding_id: id, claim: "The export button's label is cut off on narrow screens", impact: "medium", likelihood: "possible", location: { path: "app.css", line_start: 1 }, blocking: false, response: { status: "rejected", note: "fine" }, ...over });
  const first = fake("rv_first", {
    rounds: [rnd(1, [point("r1.f1", {}), point("r1.f2", { response: { status: "deferred", note: "later" } }), point("r1.f3", { blocking: true }), point("r1.f4", { over_limit: true, response: { status: "deferred", note: "" } })])],
  });
  const following = (id: string, r: Review, rounds: Review["rounds"] = []) => fake(id, { rounds, request: { rubric: "code", follows: r.id, inherited: decisionsOf(r).items } as never });
  const second = following("rv_second", first, [rnd(1, [point("r1.f1", {})])]);
  const third = following("rv_third", second);
  const stops = ["rv_first/r1.f3 (carried) was rejected", "rv_first/r1.f4 (carried) was deferred"];
  assert.equal(third.request.inherited?.length, 5);
  for (const r of [second, third]) assert.deepEqual(openBlockers(r), stops, r.id);

  // Versions 0.6 to 0.8.1 left the flags out when both were false: the finding itself says what it was.
  const old = JSON.parse(JSON.stringify(third)) as Review;
  for (const d of old.request.inherited!) {
    if (!d.blocking) delete d.blocking;
    if (!d.over_limit) delete d.over_limit;
  }
  const ctx = (...known: Review[]) => ({ repo: REMOTE, commits: new Set<string>(), byId: new Map(known.map((r) => [r.id, r])) });
  assert.deepEqual(openBlockers(old, ctx(first, second)), stops);
  // Neither flag, but the finding did block: as in a decision from before 0.6.
  for (const d of old.request.inherited!) {
    delete d.blocking;
    delete d.over_limit;
  }
  assert.deepEqual(openBlockers(old, ctx(first, second)), stops);
  // The review, or the finding in it, cannot be found: unknown, so it still stops.
  assert.equal(openBlockers(old, ctx(second)).length, 4);
  assert.equal(openBlockers(old, ctx(fake("rv_first"), second)).length, 4);
  assert.equal(openBlockers(old).length, 5);
  // One false flag says nothing about the other: f1 was small, f3 blocked, f4 was over the limit.
  for (const flags of [{ blocking: false }, { over_limit: false }, { blocking: false, over_limit: null }]) {
    const one = (n: number) => fake("rv_one", { request: { rubric: "code", inherited: [{ ref: `rv_first/r1.f${n}`, status: "rejected", ...flags }] } as never });
    assert.deepEqual([1, 3, 4].map((n) => openBlockers(one(n), ctx(first)).length), [0, 1, 1], JSON.stringify(flags));
    assert.equal(openBlockers(one(1), ctx()).length, 1, JSON.stringify(flags));
  }
});

test("history rules: a review before 0.6 in the pull request counts; close time and clean approval come from history", () => {
  const legacy = fake("rv_legacy", { rounds: [{ ...rnd(1, []), snapshot: { git: { head_sha: "aaa" } } as never }] });
  const other = fake("rv_other", { rounds: [{ ...rnd(1, []), snapshot: { git: { head_sha: "aaa", remote_url: "https://git.example/else.git" } } as never }] });
  assert.deepEqual(prReviews([legacy, other], "rv_x", "https://git.example/northwind/shop.git", new Set(["aaa"])).map((r) => r.id), ["rv_legacy"]);
  // A gate answer added later does not move the close time.
  const closed = fake("rv_closed", { history: [{ at: "2026-12-01T00:00:00Z", event: "round_finished", detail: "round 1: 0 blocking, 0 advisory, state approved" }, { at: "2026-12-30T00:00:00Z", event: "gate", detail: "" }] });
  assert.equal(closedAt(closed), "2026-12-01T00:00:00Z");
  // Approved only through a sign-off after an escalation: not the author's clean record.
  assert.equal(approvedClean(fake("rv_esc", { signoff: { by: "p", note: "", at: "", from_state: "escalated" } })), false);
  assert.equal(approvedClean(fake("rv_esc2", { history: [{ at: "", event: "round_finished", detail: "round 3: 1 blocking, 0 advisory, state escalated" }] })), false);
  assert.equal(approvedClean(closed), true);
});

test("promotion counts: outcomes meet the answer for the same head; a fixed head after a pass is a false pass; damage is reported", () => {
  const rec = (head: string, answer: string, at: string) => ({ repo: REMOTE, pr: "1", head, answer, at, policy_hash: "", facts: facts({ stops: answer === "person" ? ["x"] : [] }) });
  const reviews = [fake("rv_h", { gate: [rec("aaa", "person", "2026-12-20T10:00:00Z"), rec("bbb", "pass", "2026-12-20T11:00:00Z")] as never })];
  const out = (head: string, outcome: string, at: string) => ({ repo: REMOTE, pr: "1", head, outcome, at }) as never;
  // A fixed, then B passed and merged: no false pass.
  const fine = history(reviews, { records: [out("aaa", "fixed", "2026-12-20T10:30:00Z"), out("bbb", "merged", "2026-12-20T12:00:00Z")], damaged: [] }, POLICY, true);
  assert.deepEqual([fine.counted, fine.passes, fine.false_passes], [1, 1, 0]);
  // B passed, then was fixed: a false pass, even though a later head merged.
  const bad = history(reviews, { records: [out("bbb", "fixed", "2026-12-20T12:00:00Z"), out("ccc", "merged", "2026-12-20T13:00:00Z")], damaged: [] }, POLICY, true);
  assert.equal(bad.false_passes, 1);
  // An outcome for a head the gate never answered does not count.
  assert.equal(history(reviews, { records: [out("zzz", "merged", "2026-12-20T13:00:00Z")], damaged: [] }, POLICY, true).counted, 0);
  // A damaged outcome line.
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "rb-outcomes-")), "gate-outcomes.jsonl");
  writeFileSync(file, `${JSON.stringify({ repo: REMOTE, pr: "1", head: "b".repeat(40), outcome: "merged", at: "2026-12-20T12:00:00Z" })}\n{"repo": "x", "outco\n`);
  const read = readOutcomes(file);
  assert.deepEqual([read.records.length, read.damaged], [1, [`${file}:2`]]);
  assert.equal(history(reviews, read, POLICY, true).complete, false);
});

test("globs: ** across folders, * within a name, a trailing slash for a folder", () => {
  assert.ok(globMatch("**/migrations/**", "db/migrations/1.sql"));
  assert.ok(globMatch("**/migrations/**", "migrations/1.sql"));
  assert.ok(globMatch("**/*.md", "README.md"));
  assert.ok(globMatch("src/billing/", "src/billing/a/b.ts"));
  assert.ok(!globMatch("*.md", "docs/a.md"));
  assert.ok(!globMatch(".github/**", "x.github/a"));
});

// End to end ---------------------------------------------------------------

let tmp: string;
let client: Client;
let configFile: string;

function sh(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "init.defaultBranch=main", ...args], { cwd }).toString();
}
const REMOTE = "https://git.example/northwind/shop.git";

/** A repository with main, a remote address, and a branch with one commit of the given files. */
function prRepo(name: string, files: Record<string, string | Buffer>, base: Record<string, string> = { "src/app.js": "export const x = 1;\n" }): { repo: string; head: string } {
  const repo = path.join(tmp, name);
  mkdirSync(repo);
  for (const [f, c] of Object.entries(base)) {
    mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    writeFileSync(path.join(repo, f), c);
  }
  sh(repo, "init", "-q");
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "base");
  sh(repo, "remote", "add", "origin", REMOTE);
  sh(repo, "checkout", "-q", "-b", "feature");
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    writeFileSync(path.join(repo, f), c);
  }
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "change");
  return { repo, head: sh(repo, "rev-parse", "HEAD").trim() };
}

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };
async function call(name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as ToolResult;
  // The answer's JSON block; some tools add a small one after it (for example the unanswered list).
  const blocks = res.isError ? [] : res.content.map((c) => c.text).filter((t) => t.trim().startsWith("{")).map((t) => JSON.parse(t));
  const json = res.isError ? null : (blocks.find((b) => b.review_id || b.answer) ?? blocks.at(-1));
  return { res, text: res.content.map((c) => c.text).join("\n"), json };
}
async function review(repo: string, extra: Record<string, unknown> = {}) {
  const r = await call("review_submit", { artifact: { git: { repo, mode: "base", base: "main" } }, rubric: "code", intent: "x", wait_seconds: 30, ...extra });
  assert.ok(r.json, r.text);
  return r.json;
}
/** CI's values: the target branch's commit comes from CI, here the repository's main. */
const gate = (review_id: string, repo: string, head: string, extra: Record<string, unknown> = {}) =>
  call("review_gate", { review_id, repo: REMOTE, pr: "7", target: "main", target_sha: sh(repo, "rev-parse", "main").trim(), head, author: "anthropic", ...extra });

before(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "review-bus-gate-"));
  const fake = (vendor: string) => ({ type: "command", command: process.execPath, args: [path.join(ROOT, "test/fake-reviewer.mjs")], vendor, timeout_seconds: 60 });
  configFile = path.join(tmp, "config.json");
  const unknown = { type: "command", command: process.execPath, args: [path.join(ROOT, "test/fake-reviewer.mjs")], timeout_seconds: 60 }; // no vendor: "other"
  writeFileSync(configFile, JSON.stringify({ storage: { documents: path.join(tmp, "reviews") }, default_reviewers: ["reviewer_a", "reviewer_b"], adapters: { reviewer_a: fake("openai"), reviewer_b: fake("google"), solo: fake("openai"), unknown } }));
  // claude-code is recognised as an Anthropic client: the author's vendor is "client", as the gate needs.
  client = new Client({ name: "claude-code", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, "dist/src/server.js")], env: { ...(process.env as Record<string, string>), REVIEW_BUS_CONFIG: configFile, REVIEW_BUS_LOG: path.join(tmp, "mcp.log") }, stderr: "inherit" }));
});

after(async () => {
  await client?.close();
});

test("gate: a small, well-reviewed pull request would pass; the answer and its facts are recorded", async () => {
  const { repo, head } = prRepo("clean", { "src/app.js": "export const x = 2;\n" });
  const r = await review(repo);
  assert.equal(r.state, "approved");
  const { json, text } = await gate(r.review_id, repo, head);
  assert.ok(json, text);
  assert.deepEqual([json.answer, json.mode, json.stops], ["pass", "shadow", []]);
  assert.match(text, /Gate \(shadow mode\): would pass/);
  const saved = JSON.parse(readFileSync(path.join(tmp, "reviews", r.review_id, "review.json"), "utf8"));
  assert.equal(saved.gate.length, 1);
  assert.deepEqual([saved.gate[0].pr, saved.gate[0].head, saved.gate[0].facts.reviewers, saved.gate[0].policy.threshold], ["7", head, 2, 75]);
  // The result and the report show the latest answer.
  const result = await call("review_result", { review_id: r.review_id });
  assert.deepEqual([result.json.gate.answer, result.json.gate.pr], ["pass", "7"]);
  assert.match(readFileSync(path.join(tmp, "reviews", r.review_id, "report.md"), "utf8"), /- Merge gate: would pass \(shadow mode\), score/);
  // A repository address with a password or token is stored and shown without it.
  const secret = await gate(r.review_id, repo, head, { repo: "https://ci:s3cret@git.example/northwind/shop.git?token=s3cret" });
  assert.equal(secret.json.answer, "pass", secret.text);
  assert.doesNotMatch(secret.text + readFileSync(path.join(tmp, "reviews", r.review_id, "review.json"), "utf8") + readFileSync(path.join(tmp, "mcp.log"), "utf8"), /s3cret/);
});

test("gate: the review must be of exactly this pull request, by this author", async () => {
  const { repo, head } = prRepo("range", { "src/app.js": "export const x = 3;\n" });
  const r = await review(repo);
  // Another commit after the review: the head is not the reviewed one.
  writeFileSync(path.join(repo, "src/app.js"), "export const x = 4;\n");
  sh(repo, "commit", "-q", "-am", "later");
  const later = sh(repo, "rev-parse", "HEAD").trim();
  assert.match((await gate(r.review_id, repo, later)).json.stops.join("\n"), /the review is of head .*, the pull request's head is/);
  // Another repository, another author vendor, a reviewer of the author's vendor.
  assert.match((await gate(r.review_id, repo, head, { repo: "https://git.example/other/repo.git" })).json.stops.join("\n"), /is not https:\/\/git\.example\/other\/repo\.git/);
  const openai = (await gate(r.review_id, repo, head, { author: "openai" })).json.stops.join("\n");
  assert.match(openai, /author vendor \(anthropic\) is not CI's \(openai\)/);
  assert.match(openai, /a reviewer is from the author's vendor \(openai\)/);

  // Another target that happens to share the merge base: not the reviewed comparison.
  sh(repo, "branch", "release", "main");
  assert.match((await gate(r.review_id, repo, head, { target: "release" })).json.stops.join("\n"), /compared with main, the pull request's target is release/);

  // Mode commit counts only for a pull request of that one commit.
  const one = await call("review_submit", { artifact: { git: { repo, mode: "commit", commit: head } }, rubric: "code", intent: "x", wait_seconds: 30 });
  assert.match((await gate(one.json.review_id, repo, later)).json.stops.join("\n"), /the review is of head/);
  const both = await call("review_submit", { artifact: { git: { repo, mode: "commit" } }, rubric: "code", intent: "x", wait_seconds: 30 });
  assert.match((await gate(both.json.review_id, repo, later)).json.stops.join("\n"), /the review compared with .*, the pull request starts at|the review was of one commit, the pull request has 2/);
});

test("gate: reviewers that do not count, a draft, or an earlier deferred blocker of the same pull request", async () => {
  const { repo, head } = prRepo("evidence", { "src/app.js": "export const x = 5;\n" });
  // A reviewer without a known vendor proves no independence.
  const nobody = await review(repo, { reviewers: ["unknown"] });
  assert.match((await gate(nobody.review_id, repo, head)).json.stops.join("\n"), /had 0 approving reviewer\(s\) that count/);
  // One that counts is enough by default, whoever else approved; the author's own vendor still is not.
  const two = path.join(tmp, "two.json");
  writeFileSync(two, JSON.stringify({ ...JSON.parse(readFileSync(configFile, "utf8")), gate: { min_reviewers: 2 } }));
  for (const reviewers of [["solo"], ["reviewer_a", "unknown"]]) {
    const r = await review(repo, { reviewers });
    const { json, text } = await gate(r.review_id, repo, head);
    assert.deepEqual([json.answer, json.stops], ["pass", []], text);
    assert.match(text, /review evidence: 80 x 40 +\(1 reviewer\(s\) from 1 vendor\(s\)/);
    assert.match((await gate(r.review_id, repo, head, { author: "openai" })).json.stops.join("\n"), /a reviewer is from the author's vendor/);
    const args = ["gate", r.review_id, "--repo", REMOTE, "--pr", "7", "--target", "main", "--target-sha", sh(repo, "rev-parse", "main").trim(), "--head", head, "--author", "anthropic"];
    const strict = spawnSync(process.execPath, [path.join(ROOT, "dist/src/cli.js"), ...args], { env: { ...process.env, REVIEW_BUS_CONFIG: two }, encoding: "utf8" });
    assert.match(strict.stdout, /would ask a person[\s\S]*had 1 approving reviewer\(s\) that count; at least 2 needed/);
    // The same reviewer listed twice is still one.
    const file = path.join(tmp, "reviews", r.review_id, "review.json");
    const twice = JSON.parse(readFileSync(file, "utf8"));
    twice.rounds.at(-1).reviewers.push(twice.rounds.at(-1).reviewers[0]);
    writeFileSync(file, JSON.stringify(twice));
    assert.match((await gate(r.review_id, repo, head)).text, /1 reviewer\(s\) from 1 vendor\(s\)/);
  }
  const draft = await review(repo, { stage: "draft" });
  assert.match((await gate(draft.review_id, repo, head)).json.stops.join("\n"), /was a draft/);

  // The first head has a finding the author defers; a fresh review of a later head without follows.
  const { repo: repo2 } = prRepo("deferred", { "src/price.js": "// Total price: EUR 24,000 excluding VAT.\n" });
  const first = await review(repo2);
  assert.equal(first.state, "changes_requested");
  const blocker = first.findings.find((f: { blocking: boolean }) => f.blocking).finding_id;
  const answered = await call("review_respond", { review_id: first.review_id, responses: first.findings.filter((f: { blocking: boolean }) => f.blocking).map((f: { finding_id: string }) => ({ finding_id: f.finding_id, status: "deferred", note: "later" })) });
  assert.equal(answered.json.state, "approved", answered.text);
  writeFileSync(path.join(repo2, "src/price.js"), "// prices elsewhere\n");
  sh(repo2, "commit", "-q", "-am", "move the price");
  const head2 = sh(repo2, "rev-parse", "HEAD").trim();
  const fresh = await review(repo2);
  assert.equal(fresh.state, "approved");
  assert.match((await gate(fresh.review_id, repo2, head2)).json.stops.join("\n"), new RegExp(`blocking finding ${first.review_id}/${blocker} was deferred`));
});

test("gate: the range comes from CI's target commit, not the clone's own branch; an unreadable review stops it", async () => {
  // Two commits; the clone's main has been moved to the first (an unreviewed migration).
  const { repo } = prRepo("stale-target", { "db/schema.sql": "create table t (id int);\n" });
  const ciMain = sh(repo, "rev-parse", "main").trim();
  sh(repo, "branch", "-f", "main", "HEAD");
  writeFileSync(path.join(repo, "src/app.js"), "export const x = 9;\n");
  sh(repo, "commit", "-q", "-am", "second");
  const head = sh(repo, "rev-parse", "HEAD").trim();
  const r = await review(repo);
  const stops = (await gate(r.review_id, repo, head, { target_sha: ciMain })).json.stops.join("\n");
  assert.match(stops, /the review compared with .*, the pull request starts at/);
  // A review folder whose review.json is broken might be one of this pull request's.
  mkdirSync(path.join(tmp, "reviews", "rv_00000000000000000000000000"), { recursive: true });
  writeFileSync(path.join(tmp, "reviews", "rv_00000000000000000000000000", "review.json"), "{ broken");
  assert.match((await gate(r.review_id, repo, head)).json.stops.join("\n"), /review rv_00000000000000000000000000 cannot be read/);
  rmSync(path.join(tmp, "reviews", "rv_00000000000000000000000000"), { recursive: true });
});

test("gate: binary files, lock file downgrades and CI files go to a person", async () => {
  const lock = (v: string) => JSON.stringify({ packages: [{ name: "acme/http", version: v }] }, null, 2);
  const { repo, head } = prRepo("risky", { "logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 0, 255]), "composer.lock": lock("1.0.0"), ".github/workflows/ci.yml": "on: push\n" }, { "src/app.js": "x\n", "composer.lock": lock("2.0.0") });
  const r = await review(repo);
  const stops = (await gate(r.review_id, repo, head)).json.stops.join("\n");
  assert.match(stops, /logo\.png is binary/);
  assert.match(stops, /composer\.lock: 1 downgrade\(s\)/);
  assert.match(stops, /\.github\/workflows\/ci\.yml is on the always-person list/);
});

test("gate: a lock file update is sized by its packages, not its lines; a listed package sends it to a person", async () => {
  // Each package has 30 lines of its own metadata, which change with the version: 180 changed lines, 3 packages.
  const lock = (v: string) => JSON.stringify({ packages: ["acme/http", "acme/log", "acme/pay"].map((name) => ({ name, version: v, extra: Array.from({ length: 30 }, (_, i) => `${v}-${i}`) })) }, null, 1);
  const { repo, head } = prRepo("sized", { "composer.lock": lock("1.0.1"), "src/app.js": "export const x = 3;\n" }, { "src/app.js": "export const x = 1;\n", "composer.lock": lock("1.0.0") });
  const r = await review(repo);
  const { json, text } = await gate(r.review_id, repo, head);
  assert.deepEqual([json.answer, json.stops], ["pass", []], text);
  const saved = () => JSON.parse(readFileSync(path.join(tmp, "reviews", r.review_id, "review.json"), "utf8"));
  const { lines, packages, lock_packages } = saved().gate[0].facts;
  assert.deepEqual({ lines, packages, lock_packages }, { lines: 2, packages: 3, lock_packages: { "composer.lock": ["acme/http", "acme/log", "acme/pay"] } });
  assert.match(text, /change scope: 100 x 20/);

  const listed = path.join(tmp, "listed.json");
  writeFileSync(listed, JSON.stringify({ ...JSON.parse(readFileSync(configFile, "utf8")), gate: { always_person_packages: ["acme/pay"] } }));
  const args = ["gate", r.review_id, "--repo", REMOTE, "--pr", "7", "--target", "main", "--target-sha", sh(repo, "rev-parse", "main").trim(), "--head", head, "--author", "anthropic"];
  const rb = spawnSync(process.execPath, [path.join(ROOT, "dist/src/cli.js"), ...args], { env: { ...process.env, REVIEW_BUS_CONFIG: listed }, encoding: "utf8" });
  assert.equal(rb.status, 3, rb.stderr);
  assert.match(rb.stdout, /would ask a person[\s\S]*composer\.lock changes 1 package name\(s\) on the always-person list: acme\/pay/);

  // Only a package's own metadata changed: no package stands in for the lines, so they stay in the size.
  const meta = prRepo("meta", { "composer.lock": lock("1.0.0").replace('"1.0.0-0"', '"other"') }, { "composer.lock": lock("1.0.0") });
  const m = await review(meta.repo);
  assert.match((await gate(m.review_id, meta.repo, meta.head)).json.stops.join("\n"), /composer\.lock: something besides versions/);
  const f = JSON.parse(readFileSync(path.join(tmp, "reviews", m.review_id, "review.json"), "utf8")).gate[0].facts;
  assert.deepEqual([f.lines, f.packages], [2, 0]);

  // A review whose lock record lacks the names (an older build) cannot be checked against the list.
  const file = path.join(tmp, "reviews", r.review_id, "review.json");
  const good = saved();
  // Nor can a damaged one: its counts must not make the change look smaller.
  for (const damage of [{ packages: undefined }, { packages: [1] }, { packages_changed: null }, { packages_changed: -3 }, { packages_changed: 0 }, { packages: [], packages_changed: 0 }, { packages_changed: 4 }, { lines: 1e6 }, { lines: -1 }, { lines: undefined }]) {
    const bad = JSON.parse(JSON.stringify(good));
    for (const l of bad.rounds.at(-1).snapshot.git.locks) Object.assign(l, damage);
    writeFileSync(file, JSON.stringify(bad));
    assert.match((await gate(r.review_id, repo, head)).json.stops.join("\n"), /composer\.lock: the review has no usable record of which packages changed/, JSON.stringify(damage));
    assert.ok(saved().gate.at(-1).facts.lines > 100, "the raw lines stay in the size");
  }
  writeFileSync(file, JSON.stringify(good));
});

test("rb gate: exit 3 in shadow mode, 0 and 1 in enforce mode; outcomes and history", async () => {
  const { repo, head } = prRepo("cli", { "src/app.js": "export const x = 6;\n" });
  const r = await review(repo);
  const rb = (args: string[], config = configFile) => spawnSync(process.execPath, [path.join(ROOT, "dist/src/cli.js"), ...args], { env: { ...process.env, REVIEW_BUS_CONFIG: config }, encoding: "utf8" });
  const gateArgs = ["gate", r.review_id, "--repo", REMOTE, "--pr", "9", "--target", "main", "--target-sha", sh(repo, "rev-parse", "main").trim(), "--head", head, "--author", "anthropic"];
  const shadow = rb(gateArgs);
  assert.equal(shadow.status, 3, shadow.stderr);
  assert.match(shadow.stdout, /would pass/);
  const enforce = path.join(tmp, "enforce.json");
  writeFileSync(enforce, JSON.stringify({ ...JSON.parse(readFileSync(configFile, "utf8")), gate: { mode: "enforce" } }));
  assert.equal(rb(gateArgs, enforce).status, 0);
  assert.equal(rb([...gateArgs.slice(0, -2), "--author", "openai"], enforce).status, 1);
  // Every failure is exit 2, never 1 (which means "a person decides"): missing values, a missing id,
  // an unknown option, a broken config.
  assert.equal(rb(["gate", r.review_id, "--repo", REMOTE], enforce).status, 2);
  assert.equal(rb(["gate", "--repo", REMOTE], enforce).status, 2);
  assert.equal(rb([...gateArgs, "--bogus"], enforce).status, 2);
  const broken = path.join(tmp, "broken.json");
  writeFileSync(broken, "{ not json");
  assert.equal(rb(gateArgs, broken).status, 2);

  // Outcomes: the pull request was then fixed, so its pass counts as a false pass.
  // The full commit id is needed: the 12 characters a reader might copy would match no answer.
  assert.equal(rb(["gate", "--record", "fixed", "--repo", REMOTE, "--pr", "9", "--head", head.slice(0, 12)]).status, 2);
  assert.match(shadow.stdout, new RegExp(`head ${head}`));
  assert.equal(rb(["gate", "--record", "fixed", "--repo", REMOTE, "--pr", "9", "--head", head]).status, 0);
  const h = rb(["gate", "--history", "--json"]);
  const hist = JSON.parse(h.stdout);
  const pr9 = hist.prs.find((p: { pr: string }) => p.pr === "9");
  assert.deepEqual(pr9.outcomes.map((o: { outcome: string }) => o.outcome), ["fixed"]);
  assert.ok(hist.false_passes >= 1);
  // Replay under a stricter policy: the same recorded facts no longer pass.
  const strict = path.join(tmp, "strict.json");
  writeFileSync(strict, JSON.stringify({ ...JSON.parse(readFileSync(configFile, "utf8")), gate: { threshold: 99 } }));
  const replayed = JSON.parse(rb(["gate", "--history", "--replay", "--json"], strict).stdout);
  assert.equal(replayed.prs.find((p: { pr: string }) => p.pr === "9").answers.every((a: { answer: string }) => a.answer === "person"), true);
  assert.equal(rb(["gate", "--record", "maybe", "--repo", REMOTE, "--pr", "9", "--head", head]).status, 2);
  // Help on a gate call is never exit 0.
  assert.equal(rb([...gateArgs, "--help"], enforce).status, 2);
  assert.equal(rb([...gateArgs, "-h"]).status, 2);
  // A decision mixed with --history or --record is refused, never answered.
  assert.equal(rb([...gateArgs, "--history"]).status, 2);
  assert.equal(rb([...gateArgs, "--record", "merged"]).status, 2);
});

test("git replacement objects cannot change what is reviewed or checked", async () => {
  const { repo, head } = prRepo("replaced", { "src/app.js": "export const real = 'dangerous';\n" });
  // A harmless commit on the side, put in place of the head for this clone only.
  sh(repo, "checkout", "-q", "-b", "side", "main");
  writeFileSync(path.join(repo, "src/app.js"), "export const x = 1; // harmless\n");
  sh(repo, "commit", "-q", "-am", "harmless");
  const harmless = sh(repo, "rev-parse", "HEAD").trim();
  sh(repo, "checkout", "-q", "feature");
  sh(repo, "replace", head, harmless);
  const r = await review(repo);
  assert.match(readFileSync(path.join(tmp, "reviews", r.review_id, "r1/change.md"), "utf8"), /dangerous/);
  assert.equal((await gate(r.review_id, repo, head)).json.answer, "pass");
});

test("identities, states and counts: SSH and HTTPS are one repository; a later sign-off does not count; lines inside hunks", () => {
  for (const u of ["https://git.example/Team/Shop.git", "git@git.example:Team/Shop.git", "ssh://git@GIT.example:22/Team/Shop", "https::https://ci:x@git.example/Team/Shop/"]) assert.equal(repoIdentity(u), "git.example/Team/Shop", u);
  assert.notEqual(repoIdentity("https://git.example/team/shop.git"), repoIdentity("https://git.example/Team/Shop.git"));
  const ssh = fake("rv_ssh", { rounds: [{ ...rnd(1, []), snapshot: { git: { head_sha: "aaa", remote_url: "git@git.example:northwind/shop.git" } } as never }] });
  assert.deepEqual(prReviews([ssh], "rv_x", REMOTE, new Set(["aaa"])).map((r) => r.id), ["rv_ssh"]);

  // Awaiting a sign-off when the new review started; signed off afterwards: still not an approval then.
  const waiting = fake("rv_wait", {
    state: "approved",
    history: [
      { at: "2026-12-20T09:00:00Z", event: "closed_by_author", detail: "all blocking findings answered, state awaiting_signoff" },
      { at: "2026-12-20T11:00:00Z", event: "signed_off", detail: "by someone from awaiting_signoff" },
    ],
  });
  assert.deepEqual(stateAt(waiting, "2026-12-20T10:00:00Z"), { state: "awaiting_signoff", escalated: false });
  assert.deepEqual(stateAt(waiting, "2026-12-20T12:00:00Z"), { state: "approved", escalated: false });

  // Changed lines that start with ++ or -- are lines too.
  const patch = "diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1,2 +1,2 @@\n--- removed comment\n+++i;\n+++j;\n context\n";
  assert.deepEqual(countLines(patch), { insertions: 2, deletions: 1 });
});

test("blockers in context: an unrelated later round re-reviews nothing; a carried decision a person signed off is settled; damage is counted", () => {
  const accepted = { finding_id: "r1.f1", blocking: true, response: { status: "accepted" } };
  const elsewhere = { ...rnd(2, []), snapshot: { git: { head_sha: "zzz", remote_url: REMOTE } } as never };
  const ctx = { repo: REMOTE, commits: new Set(["aaa"]), base: "base0", byId: new Map<string, Review>(), contains: () => true };
  assert.match(openBlockers(fake("rv_unrel", { rounds: [{ ...rnd(1, [accepted]), snapshot: { git: { head_sha: "aaa" } } as never }, elsewhere] }), ctx).join(), /no completed round of this pull request re-reviewed/);
  const here = { ...rnd(2, []), snapshot: { git: { mode: "base", base_sha: "base0", head_sha: "aaa", remote_url: REMOTE } } as never };
  assert.deepEqual(openBlockers(fake("rv_rel", { rounds: [{ ...rnd(1, [accepted]), snapshot: { git: { head_sha: "aaa" } } as never }, here] }), ctx), []);
  const source = fake("rv_src", { signoff: { by: "p", note: "", at: "", from_state: "approved" } });
  const follow = fake("rv_follow", { request: { rubric: "code", inherited: [{ ref: "rv_src/r1.f1", status: "deferred", blocking: true }] } as never });
  assert.deepEqual(openBlockers(follow, { ...ctx, byId: new Map([["rv_src", source]]) }), []);
  assert.equal(history([], { records: [], damaged: [] }, POLICY, false, ["rv_gone"]).complete, false);

  // Outcome lines with an empty field or a timestamp that is not one are damage, not silently dropped.
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "rb-outcomes-")), "gate-outcomes.jsonl");
  const ok = { repo: REMOTE, pr: "1", head: "aaa", outcome: "merged", at: "2026-12-20T12:00:00Z" };
  const full = "a".repeat(40);
  writeFileSync(file, [{ ...ok, head: full }, { ...ok, head: full, at: "" }, { ...ok, head: full, at: "yesterday" }, { ...ok, head: "" }, { ...ok, head: full, pr: " " }, { ...ok, head: "a".repeat(41) }, { ...ok, head: "a".repeat(63) }, { ...ok, head: "a".repeat(64) }].map((o) => JSON.stringify(o)).join("\n") + "\n");
  assert.deepEqual(readOutcomes(file).damaged.map((d) => d.split(":").at(-1)), ["2", "3", "4", "5", "6", "7"]);
});

test("round 3 points: whole-PR re-reviews only, shallow clones, known vendors, advisories from every round, damaged records, timestamps as moments", async () => {
  // A later round of one commit (mode commit) does not re-review an accepted fix.
  const accepted = { finding_id: "r1.f1", blocking: true, response: { status: "accepted" } };
  const ctx = { repo: REMOTE, commits: new Set(["aaa"]), base: "base0", byId: new Map<string, Review>(), contains: () => true };
  const oneCommit = { ...rnd(2, []), snapshot: { git: { mode: "commit", head_sha: "aaa", remote_url: REMOTE } } as never };
  assert.match(openBlockers(fake("rv_c1", { rounds: [{ ...rnd(1, [accepted]), snapshot: { git: { head_sha: "aaa" } } as never }, oneCommit] }), ctx).join(), /no completed round of this pull request/);
  const whole = { ...rnd(2, []), snapshot: { git: { mode: "base", base_sha: "base0", head_sha: "aaa", remote_url: REMOTE } } as never };
  assert.deepEqual(openBlockers(fake("rv_c2", { rounds: [{ ...rnd(1, [accepted]), snapshot: { git: { head_sha: "aaa" } } as never }, whole] }), ctx), []);

  // Advisory findings rated high count from every round.
  const high = { finding_id: "r1.f2", blocking: false, impact: "high", response: null };
  assert.equal(openHighAdvisories(fake("rv_adv", { rounds: [rnd(1, [high]), rnd(2, [])] })), 1);

  // A shallow clone is refused.
  const { repo, head } = prRepo("shallow-src", { "src/app.js": "export const x = 7;\n" });
  const shallow = path.join(tmp, "shallow");
  execFileSync("git", ["clone", "-q", "--depth", "1", "--no-single-branch", `file://${repo}`, shallow]);
  assert.throws(() => pullRequestRange(shallow, sh(repo, "rev-parse", "main").trim(), head), /is shallow/);

  // An author vendor that is not a known one.
  const r = await review(repo);
  assert.match((await gate(r.review_id, repo, head, { author: "other" })).json.stops.join("\n"), /CI's author vendor \(other\) is not a known vendor/);

  // A review.json that is valid JSON but not a review counts as unreadable, for decisions and history.
  const bad = path.join(tmp, "reviews", "rv_11111111111111111111111111");
  mkdirSync(bad, { recursive: true });
  writeFileSync(path.join(bad, "review.json"), "{}");
  assert.match((await gate(r.review_id, repo, head)).json.stops.join("\n"), /review rv_11111111111111111111111111 cannot be read/);
  rmSync(bad, { recursive: true });

  // Timestamps are moments: .5Z and .500Z are the same; February 30 is damage.
  const rec = { repo: REMOTE, pr: "1", head: "aaa", answer: "pass", at: "2026-12-20T10:00:00.500Z", policy_hash: "", facts: facts() };
  const same = history([fake("rv_t", { gate: [rec] as never })], { records: [{ repo: REMOTE, pr: "1", head: "aaa", outcome: "fixed", at: "2026-12-20T10:00:00.5Z" }], damaged: [] }, POLICY, true);
  assert.equal(same.false_passes, 1);
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "rb-outcomes-")), "gate-outcomes.jsonl");
  writeFileSync(file, JSON.stringify({ repo: REMOTE, pr: "1", head: "a".repeat(40), outcome: "merged", at: "2026-02-30T10:00:00Z" }) + "\n");
  assert.equal(readOutcomes(file).damaged.length, 1);
});

test("follow-up points: a re-review must start from the pull request's base; old commit-mode reviews; ports; damaged records", async () => {
  const accepted = { finding_id: "r1.f1", blocking: true, response: { status: "accepted" } };
  const ctx = { repo: REMOTE, commits: new Set(["aaa", "bbb"]), base: "base0", byId: new Map<string, Review>(), contains: () => true };
  // Compared with a local branch moved onto the fix (base aaa): it covers only part of the pull request.
  const partial = { ...rnd(2, []), snapshot: { git: { mode: "base", base_sha: "aaa", head_sha: "bbb", remote_url: REMOTE } } as never };
  assert.match(openBlockers(fake("rv_part", { rounds: [{ ...rnd(1, [accepted]), snapshot: { git: { head_sha: "aaa" } } as never }, partial] }), ctx).join(), /no completed round of this pull request/);
  const full = { ...rnd(2, []), snapshot: { git: { mode: "base", base_sha: "base0", head_sha: "bbb", remote_url: REMOTE } } as never };
  assert.deepEqual(openBlockers(fake("rv_full", { rounds: [{ ...rnd(1, [accepted]), snapshot: { git: { head_sha: "aaa" } } as never }, full] }), ctx), []);

  // Before 0.6 mode commit recorded the checked-out HEAD; its base_ref still names the reviewed commit.
  const legacyCommit = fake("rv_oldc", { rounds: [{ ...rnd(1, []), snapshot: { git: { mode: "commit", head_sha: "mainmainmain", base_ref: "aaaaaaaaaaaa^" } } as never }] });
  assert.deepEqual(prReviews([legacyCommit], "rv_x", REMOTE, new Set(["aaaaaaaaaaaa1234567890123456789012345678"])).map((r) => r.id), ["rv_oldc"]);

  // Non-default ports are other services; default ones are the same.
  assert.notEqual(repoIdentity("https://git.example:8443/team/shop.git"), repoIdentity("https://git.example:9443/team/shop.git"));
  assert.equal(repoIdentity("https://git.example:443/team/shop.git"), repoIdentity("git@git.example:team/shop.git"));

  // A git round without its commit, and a recorded answer without its time or policy, count as unreadable.
  const { repo, head } = prRepo("damaged", { "src/app.js": "export const x = 8;\n" });
  const r = await review(repo);
  const dir = path.join(tmp, "reviews", "rv_22222222222222222222222222");
  mkdirSync(dir, { recursive: true });
  const base = JSON.parse(readFileSync(path.join(tmp, "reviews", r.review_id, "review.json"), "utf8"));
  const broken = { ...base, id: "rv_22222222222222222222222222", rounds: base.rounds.map((rd: { snapshot: object }) => ({ ...rd, snapshot: { kind: "git" } })) };
  writeFileSync(path.join(dir, "review.json"), JSON.stringify(broken));
  assert.match((await gate(r.review_id, repo, head)).json.stops.join("\n"), /review rv_22222222222222222222222222 cannot be read/);
  writeFileSync(path.join(dir, "review.json"), JSON.stringify({ ...base, id: "rv_22222222222222222222222222", gate: [{ facts: {}, head, pr: "1", repo: REMOTE, answer: "pass" }] }));
  assert.match((await gate(r.review_id, repo, head)).json.stops.join("\n"), /review rv_22222222222222222222222222 cannot be read/);
  rmSync(dir, { recursive: true });
});

test("second follow-up: a re-review must include the commit the blocker was raised on; damaged fields count as unreadable", () => {
  // Raised on B; the later round reviewed A, which does not contain B.
  const accepted = { finding_id: "r1.f1", blocking: true, response: { status: "accepted" } };
  const onB = { ...{ ...rnd(1, [accepted]), snapshot: { git: { head_sha: "aaa" } } as never }, snapshot: { git: { mode: "base", base_sha: "base0", head_sha: "bbb", remote_url: REMOTE } } as never };
  const onA = { ...rnd(2, []), snapshot: { git: { mode: "base", base_sha: "base0", head_sha: "aaa", remote_url: REMOTE } } as never };
  const contains = (head: string, commit: string) => head === commit || (head === "bbb" && commit === "aaa");
  const ctx = { repo: REMOTE, commits: new Set(["aaa", "bbb"]), base: "base0", byId: new Map<string, Review>(), contains };
  assert.match(openBlockers(fake("rv_back", { rounds: [onB, onA] }), ctx).join(), /no completed round of this pull request/);
  const onB2 = { ...rnd(2, []), snapshot: { git: { mode: "base", base_sha: "base0", head_sha: "bbb", remote_url: REMOTE } } as never };
  assert.deepEqual(openBlockers(fake("rv_fwd", { rounds: [onB, onB2] }), ctx), []);

  // The store's shape check, field by field.
  const round = { n: 1, findings: [{ finding_id: "r1.f1", blocking: true, response: { status: "deferred" } }], reviewers: [{ status: "done", vendor: "openai", adapter: "codex" }], snapshot: { kind: "git", git: { head_sha: "a", base_sha: "b" } } };
  const good = { id: "rv_x", state: "approved", created_at: "2026-12-20T10:00:00Z", rounds: [round], history: [], request: { artifact: { git: {} } }, author: {} } as never as Review;
  assert.equal(gateReadable(good, "rv_x"), true);
  const without = (patch: (r: Record<string, unknown>) => void) => {
    const copy = JSON.parse(JSON.stringify(good));
    patch(copy);
    return gateReadable(copy, "rv_x");
  };
  assert.equal(without((r) => delete (r.rounds as { findings: Record<string, unknown>[] }[])[0].findings[0].blocking), false);
  const overLimit = (value: unknown) => without((r) => ((r.rounds as { findings: Record<string, unknown>[] }[])[0].findings[0].over_limit = value));
  assert.deepEqual([true, false, null, 0, ""].map(overLimit), [true, true, false, false, false]);
  assert.equal(without((r) => ((r.rounds as { snapshot: unknown }[])[0].snapshot = {})), false);
  assert.equal(without((r) => ((r.rounds as { reviewers: unknown[] }[])[0].reviewers = [{ status: "done" }])), false);
  const answer = { at: "2026-12-20T11:00:00Z", head: "a", pr: "1", repo: REMOTE, policy_hash: "0123456789abcdef", answer: "pass", facts: facts() };
  assert.equal(without((r) => (r.gate = [answer])), true);
  assert.equal(without((r) => (r.gate = [{ ...answer, policy_hash: "" }])), false);
  assert.equal(without((r) => (r.gate = [{ ...answer, facts: {} }])), false);
  assert.equal(without((r) => (r.gate = [{ ...answer, facts: { ...facts(), lock_packages: { "composer.lock": [1] } } }])), false);
  // An answer from the first 0.6 builds has no packages at all: it stays readable and counts; half of them is damage.
  // Nor a vendor count, and its policy no min_reviewers.
  const { lock_packages: _l, packages: _p, reviewer_vendors: _v, ...first } = facts();
  const { min_reviewers: _m, always_person_packages: _a, ...firstPolicy } = POLICY;
  const old = { ...answer, policy: firstPolicy, facts: first };
  assert.equal(without((r) => (r.gate = [old])), true);
  assert.equal(without((r) => (r.gate = [{ ...old, facts: { ...first, packages: 0 } }])), false);
  // A newer answer without its vendor count is damaged: replay would take two reviewers of one vendor for two vendors.
  assert.equal(without((r) => (r.gate = [{ ...old, policy: POLICY }])), false);
  assert.equal(without((r) => (r.gate = [{ ...old, policy: undefined }])), false);
  // The stops it recorded for too few reviewers or one vendor still hold when it is replayed, under either minimum.
  for (const min_reviewers of [1, 2]) {
    const replayed = (over: Partial<GateFacts>) => decide({ ...first, ...over }, { ...POLICY, min_reviewers }).answer;
    assert.equal(replayed({}), "pass");
    assert.equal(replayed({ reviewers: 1, stops: ["the last round had 1 approving reviewer(s) that count; at least two are needed"] }), "person");
    assert.equal(replayed({ stops: ["the reviewers were not from at least two vendors"] }), "person");
  }
  // More vendors than reviewers, or none for a reviewer, is damage.
  for (const reviewer_vendors of [0, 3, -1, 1.5]) assert.equal(without((r) => (r.gate = [{ ...answer, facts: { ...facts(), reviewer_vendors } }])), false);
  // An answer that could pass must name the packages of each lock file it covers, and its count must fit them.
  const locked = { ...facts(), lock_jumps: { "composer.lock": false }, lock_packages: { "composer.lock": ["acme/pay"] }, packages: 1 };
  assert.equal(without((r) => (r.gate = [{ ...answer, facts: locked }])), true);
  for (const damage of [{ lock_packages: {} }, { packages: 0 }, { packages: 2 }, { packages: 0.5 }]) assert.equal(without((r) => (r.gate = [{ ...answer, facts: { ...locked, ...damage } }])), false, JSON.stringify(damage));
  const twoLocks = { ...locked, lock_jumps: { "composer.lock": false, "app/composer.lock": false }, lock_packages: { "composer.lock": ["a/a", "a/b", "a/c"], "app/composer.lock": ["a/a", "a/b", "a/c"] } };
  assert.equal(without((r) => (r.gate = [{ ...answer, facts: { ...twoLocks, packages: 6 } }])), true);
  assert.equal(without((r) => (r.gate = [{ ...answer, facts: { ...twoLocks, packages: 1 } }])), false);
  // Replayed: as before without a lock file, a person with one.
  assert.equal(decide(first, POLICY).answer, "pass");
  assert.match(decide({ ...first, paths: ["composer.lock"] }, POLICY).stops.join(), /recorded without the lock files' packages/);
  assert.equal(without((r) => (r.gate = [{ ...answer, head: " " }])), false);
  // A damaged sign-off, a reviewer without its adapter, and a track record without numbers.
  assert.equal(without((r) => (r.signoff = {})), false);
  assert.equal(without((r) => (r.signoff = { by: "Pat", at: "2026-12-20T12:00:00Z", from_state: "escalated", note: "" })), true);
  assert.equal(without((r) => delete (r.rounds as { reviewers: Record<string, unknown>[] }[])[0].reviewers[0].adapter), false);
  assert.equal(without((r) => (r.gate = [{ ...answer, facts: { ...facts(), track: {} } }])), false);
  assert.equal(without((r) => (r.gate = [{ ...answer, facts: { ...facts(), track: { n: 2, approved: 5, blocking_per_round: 0 } } }])), false);
});
