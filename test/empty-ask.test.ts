// A reviewer that asks for changes but names none: the answer cannot be used, and the review must
// never end approved because of it. The answers here are made up (test/fake-reviewer.mjs --empty-ask).
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { Engine } from "../src/engine.js";
import type { AuthorInfo, Review } from "../src/types.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PERSON: AuthorInfo = { client: "test", vendor: null, vendor_source: "person" };
let tmp: string;
let fixed: string;

/** A fresh config (one test changes its file while a round runs) and an engine on it. */
function engine(name: string, extra: Record<string, unknown> = {}): Engine {
  const file = path.join(tmp, `${name}.json`);
  const fake = (args: string[] = [], timeout = 30) => ({ type: "command", command: process.execPath, args: [path.join(ROOT, "test/fake-reviewer.mjs"), ...args], timeout_seconds: timeout });
  writeFileSync(
    file,
    JSON.stringify({
      storage: { documents: path.join(tmp, `reviews-${name}`) },
      adapters: {
        fake: fake(),
        once: fake(["--empty-ask=1"]),
        always: fake(["--empty-ask=9"]),
        breaks: fake(["--empty-ask=1", "--then-fail"]),
        // 2 s for the first answer leave 5 of 8 for a second that needs 7: only a cap on the rest stops it.
        capped: fake(["--empty-ask=1", "--sleep=2000", "--then-sleep=5000"], 8),
        codex: { type: "codex", command: path.join(ROOT, "test/fake-codex.mjs"), args: ["--fake-empty-then-silent"], timeout_seconds: 30 },
        person: { type: "pull" },
      },
      ...extra,
    }),
  );
  return new Engine(loadConfig(file));
}

/** The document has nothing blocking left, so only a reviewer's verdict can hold the review up. */
async function review(e: Engine, artifact: string, reviewer: string | string[], rubric = "proposal"): Promise<Review> {
  const r = await e.submit(
    { artifact: { path: artifact }, pages: [], rubric, intent: "x", assumptions: [], criteria: [], reviewers: [reviewer].flat().map((name) => ({ name })), stage: "pre-merge" },
    PERSON,
    10,
  );
  await e.settled(r.id);
  return e.get(r.id);
}

const run = (r: Review, name: string) => r.rounds.at(-1)!.reviewers.find((x) => x.name === name)!;
const calls = (e: Engine, r: Review) => readFileSync(path.join(e.store.roundDir(r.id, 1), "empty-ask-calls"), "utf8").length;

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "review-bus-empty-ask-"));
  fixed = path.join(tmp, "fixed.md");
  copyFileSync(path.join(ROOT, "test/fixtures/proposal-bluefin.md"), fixed);
  writeFileSync(
    fixed,
    readFileSync(fixed, "utf8")
      .replace("Total price: EUR 24,000 excluding VAT.", "Total price: EUR 22,500 excluding VAT.")
      .replace("The assistant will resolve 70% of incoming support questions", "We target 70% of incoming support questions resolved"),
  );
});
after(() => rmSync(tmp, { recursive: true, force: true }));

test("asked once more in the same round, and the second answer counts", async () => {
  const e = engine("once");
  const r = await review(e, path.join(ROOT, "test/fixtures/proposal-bluefin.md"), "once");
  assert.equal(calls(e, r), 2);
  assert.deepEqual([r.state, r.rounds.length, run(r, "once").status], ["changes_requested", 1, "done"]);
  assert.ok(r.rounds[0].findings.some((f) => f.blocking));
  assert.deepEqual(r.history.filter((h) => h.event === "unusable_answer").map((h) => h.detail), ["once asked for changes without naming any"]);
  assert.match(readFileSync(path.join(e.store.roundDir(r.id, 1), "internal", "once.unusable.json"), "utf8"), /marmalade/);
});

test("one reviewer, twice unusable: failed with the reason, never approved", async () => {
  const e = engine("always");
  const r = await review(e, fixed, "always");
  assert.equal(calls(e, r), 2); // once more, not until it works
  assert.deepEqual([r.state, run(r, "always").status, run(r, "always").verdict], ["failed", "failed", null]);
  assert.match(run(r, "always").error!, /^asked for changes without naming any, also when asked once more$/);
  assert.ok(!existsSync(path.join(e.store.roundDir(r.id, 1), "always.json")));
});

test("two reviewers: the other's answer stays and it is not asked again; the review is not approved", async () => {
  const e = engine("two");
  const alone = await review(e, fixed, "fake");
  assert.equal(alone.state, "approved"); // what the good answer alone gives
  const r = await review(e, fixed, ["fake", "always"]);
  assert.deepEqual([r.state, run(r, "fake").status, run(r, "always").status], ["failed", "done", "failed"]);
  assert.equal(r.rounds[0].findings.length, alone.rounds[0].findings.length);
  const ok = await review(e, fixed, ["fake", "once"]);
  assert.deepEqual([ok.state, run(ok, "once").status], ["approved", "done"]);
});

test("the second try fails: failed, saying both", async () => {
  const e = engine("breaks");
  assert.match(run(await review(e, fixed, "breaks"), "breaks").error!, /^asked for changes without naming any; asked once more, it failed: /);
});

test("the second try gets only what is left of the reviewer's time", async () => {
  const e = engine("capped");
  const r = await review(e, fixed, "capped");
  assert.equal(calls(e, r), 2);
  assert.match(run(r, "capped").error!, /asked once more, it failed: .*timed out/);
  assert.ok(Date.parse(run(r, "capped").finished_at!) - Date.parse(run(r, "capped").started_at!) < 8500);
});

test("Codex: a second run that writes no answer does not pass off the first one's", async () => {
  const e = engine("codex");
  const r = await review(e, fixed, "codex");
  assert.equal(r.state, "failed");
  assert.match(run(r, "codex").error!, /asked once more, it failed: .*(ENOENT|no such file)/);
});

/** Runs `then` right after the unusable answer is saved: what another process could do while this one waited for the lock. */
function whenSaved(e: Engine, then: () => void) {
  const update = e.store.update.bind(e.store);
  e.store.update = (id, change) => {
    const r = update(id, change);
    if (r.history.at(-1)?.event === "unusable_answer") {
      e.store.update = update;
      then();
    }
    return r;
  };
}

function editConfig(name: string, change: (config: Record<string, unknown>) => void) {
  const file = path.join(tmp, `${name}.json`);
  const config = JSON.parse(readFileSync(file, "utf8"));
  change(config);
  writeFileSync(file, JSON.stringify(config));
}

test("an approval taken back while the first answer is saved: the work is not sent again", async () => {
  const e = engine("revoked", { allowed_reviewers: { proposal: ["always"] } });
  whenSaved(e, () => editConfig("revoked", (c) => (c.allowed_reviewers = { proposal: ["fake"] })));
  const r = await review(e, fixed, "always");
  assert.equal(calls(e, r), 1);
  assert.match(run(r, "always").error!, /was not asked again: no longer approved for proposal$/);
  assert.equal(r.state, "failed");
});

test("a reviewer moved to another vendor meanwhile is not asked again: the gate would credit the old one", async () => {
  const e = engine("moved");
  whenSaved(e, () => editConfig("moved", (c) => ((c.adapters as Record<string, { vendor?: string }>).once.vendor = "anthropic")));
  const r = await review(e, fixed, "once");
  assert.equal(calls(e, r), 1);
  assert.match(run(r, "once").error!, /its type or vendor changed in the config meanwhile$/);
  assert.equal(r.state, "failed");
});

test("a review canceled by another process is not sent again", async () => {
  const e = engine("canceled");
  const other = new Engine(loadConfig(path.join(tmp, "canceled.json")));
  const update = e.store.update.bind(e.store);
  // The cancel is saved just before the unusable answer is, well before the runner's next look at the state.
  e.store.update = (id, change) => {
    if (existsSync(path.join(e.store.roundDir(id, 1), "internal", "always.unusable.json"))) {
      e.store.update = update;
      other.cancel(id);
    }
    return update(id, change);
  };
  const r = await review(e, fixed, "always");
  assert.equal(calls(e, r), 1);
  assert.equal(r.state, "canceled");
  assert.ok(!r.history.some((h) => h.event === "unusable_answer"));
});

test("an unusable answer saved before 0.7.1 does not let a waiting round end approved", async () => {
  const e = engine("upgrade");
  const s = await e.submit({ artifact: { path: fixed }, pages: [], rubric: "proposal", intent: "x", assumptions: [], criteria: [], reviewers: [{ name: "fake" }, { name: "person" }], stage: "pre-merge" }, PERSON, 10);
  // As 0.7.0 left it: the reviewer done, its empty request for changes saved, a person still to answer.
  writeFileSync(path.join(e.store.roundDir(s.id, 1), "fake.json"), JSON.stringify({ verdict: "changes_requested", summary: "lantern oblique marmalade", findings: [] }));
  e.store.update(s.id, (r) => void (run(r, "fake").verdict = "changes_requested"));
  const later = new Engine(loadConfig(path.join(tmp, "upgrade.json")));
  const work = later.claim(s.id, "person", { by: "Ana", client: null });
  const done = await later.post(s.id, "person", work.token, { output: { verdict: "approve", summary: "Fine.", findings: [] } });
  assert.deepEqual([done.state, run(done, "fake").status, run(done, "person").status], ["failed", "failed", "done"]);
  assert.equal(run(done, "fake").error, "asked for changes without naming any");
});

test("a round finished before 0.7.1 with an unusable answer cannot be closed as approved by answering the other findings", async () => {
  const e = engine("finished");
  const r = await review(e, path.join(ROOT, "test/fixtures/proposal-bluefin.md"), ["fake", "once"]);
  assert.equal(r.state, "changes_requested");
  // As 0.7.0 left it: "once" done, its empty request for changes saved.
  writeFileSync(path.join(e.store.roundDir(r.id, 1), "once.json"), JSON.stringify({ verdict: "changes_requested", summary: "lantern oblique marmalade", findings: [] }));
  const answers = r.rounds[0].findings.map((f) => ({ finding_id: f.finding_id, status: "rejected" as const, note: "Agreed with the client." }));
  await assert.rejects(e.respond(r.id, answers, { resubmit: false }), /is incomplete: reviewer\(s\) once.* failed/);
  const now = e.get(r.id);
  assert.deepEqual([now.state, run(now, "once").status], ["changes_requested", "failed"]);
  assert.ok(now.rounds[0].findings.every((f) => f.response?.status === "rejected"));
  // The same when the saved answer is gone: nobody can tell what it asked for.
  const lost = await review(e, path.join(ROOT, "test/fixtures/proposal-bluefin.md"), ["fake", "once"]);
  rmSync(path.join(e.store.roundDir(lost.id, 1), "once.json"));
  const all = lost.rounds[0].findings.map((f) => ({ finding_id: f.finding_id, status: "rejected" as const, note: "Agreed with the client." }));
  await assert.rejects(e.respond(lost.id, all, { resubmit: false }), /is incomplete: reviewer\(s\) once.* failed/);
});

test("the time saving takes counts: with too little left, the work is not sent again", async () => {
  const e = engine("late");
  editConfig("late", (c) => ((c.adapters as Record<string, { timeout_seconds: number }>).always.timeout_seconds = 6));
  whenSaved(e, () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500));
  const r = await review(e, fixed, "always");
  assert.equal(calls(e, r), 1);
  assert.match(run(r, "always").error!, /its time \(timeout_seconds\) was used up/);
});

test("a prompt built from a confidential rubric stays confidential, whatever the rubric says by then", async () => {
  const rubrics = path.join(tmp, "swap-rubrics");
  mkdirSync(rubrics);
  const rubric = (confidential: boolean) => writeFileSync(path.join(rubrics, "swap.md"), `---\nconfidential: ${confidential}\n---\n# Swap\n\nCheck anything.\n`);
  rubric(false);
  const e = engine("swap", { rubric_paths: [rubrics] });
  const r1 = await review(e, path.join(ROOT, "test/fixtures/proposal-bluefin.md"), "once", "swap");
  // Round 2 is built from a confidential replacement, for which the reviewer is approved.
  rubric(true);
  editConfig("swap", (c) => (c.allowed_reviewers = { swap: ["once"] }));
  whenSaved(e, () => {
    rubric(false);
    editConfig("swap", (c) => delete c.allowed_reviewers);
  });
  await e.respond(r1.id, r1.rounds[0].findings.filter((f) => f.blocking).map((f) => ({ finding_id: f.finding_id, status: "accepted" as const, note: "Fixed." })), { resubmit: true });
  await e.settled(r1.id);
  const r2 = e.get(r1.id);
  assert.equal(r2.rounds.length, 2);
  assert.match(run(r2, "once").error!, /was not asked again: Rubric "swap" is confidential/);
});

test("a pull reviewer's answer of that shape is refused, and the claim stays", async () => {
  const e = engine("pull");
  const s = await e.submit({ artifact: { path: fixed }, pages: [], rubric: "proposal", intent: "x", assumptions: [], criteria: [], reviewers: [{ name: "person" }], stage: "pre-merge" }, PERSON, 5);
  const work = e.claim(s.id, "person", { by: "Ana", client: null });
  await assert.rejects(e.post(s.id, "person", work.token, { output: { verdict: "changes_requested", summary: "The price looks off.", findings: [] } }), /asks for changes but has no finding.*the claim still stands/);
  assert.equal(e.get(s.id).state, "in_review");
  // On a claim that is gone the answer says that, not that the claim still stands.
  await assert.rejects(e.post(s.id, "person", "x".repeat(64), { output: { verdict: "changes_requested", summary: "x", findings: [] } }), /No claim of "person"/);
  const done = await e.post(s.id, "person", work.token, { output: { verdict: "comment", summary: "The price looks off.", findings: [] } });
  assert.equal(done.state, "approved");
});
