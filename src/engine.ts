import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runAdapter, type AdapterResult, type ReviewJob } from "./adapters/index.js";
import { loadConfig, type Config } from "./config.js";
import { buildPrompt, rubricPart, earlierSections, historyFor, HISTORY_LIMITS, isRepeat, repeatTargets, screenshotFiles, shownDecisions, toDecision } from "./prompt.js";
import { applyGroups, applyRepeatMatches, MERGE_SCHEMA, mergeFindings, mergePrompt, REPEAT_SCHEMA, repeatPrompt, type CanBlock, type Merged, type Raised } from "./merge.js";
import { runStructured } from "./adapters/index.js";
import { computeBlocking, severityOf, wouldBlock, type PolicyOptions } from "./policy.js";
import { baseName, loadRubric } from "./rubrics.js";
import { hiddenOrigin, hiddenSince, refuseHiddenFiles } from "./hidden.js";
import { describeArtifact, snapshotRound } from "./snapshot.js";
import { checkPageUrl } from "./pages.js";
import { asksWithoutFindings, ReviewerOutput, UnnamedChanges, reviewerOutputJsonSchema } from "./spec/reviewer-output.js";
import { newReviewId, Store } from "./store.js";
import { checkEffort, resolveModelEffort, reviewerLabel, type ReviewerSpec } from "./settings.js";
import type { ArtifactRef, AuthorInfo, Decision, Finding, FindingResponse, InlineDoc, Review, ReviewRequest, ReviewerRun, ReviewState, Round, Snapshot } from "./types.js";
import { inlineName, inlinePaths, isInline, writeInline } from "./inline.js";
import { decide, gateFacts, history, readOutcomes, recordOutcome, type GateRecord, type GateRequest, type Outcome } from "./gate.js";
import { FULL_COMMIT, plainRemote, refuseHiddenAsync } from "./git.js";

/** What review_submit and rb submit pass in: like ReviewRequest, but a document may come as text. */
export type SubmitRequest = Omit<ReviewRequest, "artifact" | "related"> & {
  artifact: (ArtifactRef & { text?: InlineDoc }) | null;
  related?: (string | InlineDoc)[];
};

export interface ResponseInput {
  finding_id: string;
  /** "repeat": the finding repeats an earlier decision shown in its round (repeat_of); stored as rejected with that reason. */
  status: FindingResponse["status"] | "repeat";
  note?: string;
  repeat_of?: string;
}

/** States in which nothing more happens without a person or a new submit. */
const FINAL: ReviewState[] = ["approved", "canceled"];
/** States from which the author may start the next round. */
const RESUBMITTABLE: ReviewState[] = ["changes_requested", "failed"];
/** States in which work is still going on: the snapshot is being taken, or reviewers are working. */
export const ACTIVE: ReviewState[] = ["submitted", "in_review"];
export const isActive = (state: ReviewState) => ACTIVE.includes(state);
/** The review waits only for pull reviewers (a person or another agent), which can take days. */
export const onlyPullLeft = (review: Review) => {
  const rd = review.rounds.at(-1);
  return review.state === "in_review" && Boolean(rd) && waitingOnPull(rd!);
};

const now = () => new Date().toISOString();

/** Every reviewer of the round has finished (answered, failed, declined or missed its deadline). */
function roundSettled(rd: Round): boolean {
  return rd.reviewers.every((x) => x.status === "done" || x.status === "failed");
}

/** Only pull reviewers are still out; nobody needs to be running for the round to go on. */
function waitingOnPull(rd: Round): boolean {
  return (
    !rd.finished_at &&
    rd.reviewers.some((x) => x.adapter === "pull" && (x.status === "waiting" || x.status === "running")) &&
    rd.reviewers.every((x) => x.adapter === "pull" || x.status === "done" || x.status === "failed")
  );
}

/** One edit to a text document's last version: find must occur exactly once. */
export interface TextChange {
  find: string;
  replace: string;
}

/**
 * Applies edits to a text. Each find is located in the original text and must occur there exactly
 * once (overlapping occurrences count); edits may not overlap. They are applied by position, so an
 * earlier edit cannot move a later one onto other text. Throws, changing nothing, on any problem.
 */
export function applyChanges(text: string, changes: TextChange[]): string {
  if (!changes.length) throw new Error("changes is empty.");
  const short = (s: string) => JSON.stringify(s.length > 60 ? `${s.slice(0, 60)}...` : s);
  const spans = changes.map((c, i) => {
    let count = 0;
    let at = -1;
    for (let pos = text.indexOf(c.find); pos >= 0; pos = text.indexOf(c.find, pos + 1)) {
      if (count++ === 0) at = pos;
    }
    if (count !== 1) {
      throw new Error(`Change ${i + 1}: ${short(c.find)} occurs ${count} times in the version submitted last; it must occur exactly once (copy more of the text around it). Nothing was changed.`);
    }
    return { n: i + 1, at, end: at + c.find.length, replace: c.replace };
  });
  const ordered = [...spans].sort((a, b) => a.at - b.at);
  for (let k = 1; k < ordered.length; k++) {
    if (ordered[k].at < ordered[k - 1].end) throw new Error(`Changes ${ordered[k - 1].n} and ${ordered[k].n} overlap in the version submitted last. Nothing was changed.`);
  }
  let out = text;
  for (const s of ordered.reverse()) out = out.slice(0, s.at) + s.replace + out.slice(s.end);
  return out;
}

/**
 * The next version of a text document: edits to the version the last round reviewed (its frozen
 * copy, not the author's file, which may have changed since), as text to resubmit.
 */
function changedVersion(review: Review, reviewDir: string, changes: TextChange[]): InlineDoc {
  const round = review.rounds.at(-1);
  const snap = round?.snapshot;
  if (!review.request.artifact?.path || !snap?.file) throw new Error("changes work only for document reviews; git changes and pages are captured again on resubmit.");
  // A file given by path may have a name text documents cannot (R&D.md): keep it readable, drop the rest.
  const name = path.basename(review.request.artifact.path).replace(/[^\p{L}\p{N} ._()-]/gu, "-").replace(/^\.+/, "");
  if (snap.kind !== "markdown" && snap.kind !== "text") throw new Error(`changes work only for text documents (.md, .txt); ${name} needs its new version as a path.`);
  let text: string;
  try {
    text = readFileSync(path.join(reviewDir, snap.file), "utf8");
  } catch {
    throw new Error(`The version round ${round!.n} reviewed can no longer be read; send the new version as artifact.`);
  }
  const doc = { name, content: applyChanges(text, changes) };
  inlineName(doc); // name, emptiness and length checked now, before any answer is saved
  return doc;
}

/** The later-rounds rule a round runs under: as frozen at its start; "same" for rounds started before the rule existed. */
export function laterRounds(round: Round): "stricter" | "same" {
  return round.policy?.later_rounds ?? "same";
}

/** max_blocking from a rubric's front matter, when it is a positive whole number. */
function rubricLimit(meta: Record<string, unknown>): { max_blocking?: number } {
  const v = meta.max_blocking;
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? { max_blocking: v } : {};
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only checks that the process exists
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Pull reviewer work waiting for an answer in these reviews, oldest first. */
export function pendingFrom(reviews: Review[], reviewer?: string): PendingWork[] {
  const out: PendingWork[] = [];
  for (const r of reviews.filter((x) => x.state === "in_review")) {
    const round = r.rounds.at(-1);
    if (!round) continue;
    for (const run of round.reviewers) {
      if (run.adapter !== "pull" || (run.status !== "waiting" && run.status !== "running")) continue;
      if (reviewer && run.name !== reviewer) continue;
      out.push({
        review_id: r.id,
        round: round.n,
        reviewer: run.name,
        status: run.status === "waiting" ? "waiting" : "claimed",
        claimed_by: run.claim?.by ?? null,
        claimed_at: run.claim?.at ?? null,
        claim_id: run.claim?.id ?? null,
        deadline: run.deadline ?? null,
        rubric: r.request.rubric,
        intent: r.request.intent,
        stage: r.request.stage,
        artifact: describeArtifact(r.request),
        submitted_at: r.created_at,
      });
    }
  }
  return out.reverse();
}
export interface PendingWork {
  review_id: string;
  round: number;
  reviewer: string;
  status: "waiting" | "claimed";
  claimed_by: string | null;
  claimed_at: string | null;
  claim_id: string | null;
  deadline: string | null;
  rubric: string;
  intent: string;
  stage: string;
  artifact: string;
  submitted_at: string;
}

export interface ClaimedWork {
  review_id: string;
  round: number;
  reviewer: string;
  /** Pass it to review_post. */
  token: string;
  claimed_at: string;
  /** Names this claim (not secret); pass it to review_release to give the work back. */
  claim_id: string;
  deadline: string | null;
  round_dir: string;
  /** The work: the document as Markdown or the change, the project copy, screenshots, related documents. */
  files: string[];
  /** The same files relative to the review folder, for review_file (reviewers without this machine's disk). */
  snapshot_files: string[];
  prompt: string;
  output_schema: Record<string, unknown>;
  /** For people: the brief and the rubric on their own (the prompt has them too). */
  rubric: string;
  rubric_text: string;
  /** Git reviews: the full patch, relative to the review folder (the prompt cuts large diffs). */
  patch_file: string | null;
  intent: string;
  assumptions: string[];
  criteria: string[];
}


/** States a review can be followed from: nothing more happens to its findings. */
const FOLLOWABLE: ReviewState[] = ["approved", "awaiting_signoff", "escalated"];

/** What kind of work a request reviews: a document, a git change, or pages alone. */
function artifactKind(a: { artifact: { path?: string; git?: unknown; text?: unknown } | null }): "document" | "git" | "pages" {
  return a.artifact?.git ? "git" : a.artifact?.path || a.artifact?.text ? "document" : "pages";
}

/** Internal model calls (merge, repeat check) keep their files apart from reviewers', whatever those are named. */
function internalDir(roundDir: string): string {
  const dir = path.join(roundDir, "internal");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Where a review's carried decisions come from: every rubric of the followed chain, also of decisions left out. */
const carriedSources = (r: Review) => [...(r.request.inherited ?? []), ...(r.request.inherited_rubrics ?? [])];

/** The decisions a review leaves behind for one that follows it: its own, newest first, then what it carried. */
export function decisionsOf(earlier: Review): { items: Decision[]; left_out: number; rubrics: { rubric: string; confidential: boolean }[] } {
  const own: Decision[] = [];
  const last = earlier.rounds.at(-1);
  const rubric = earlier.request.rubric;
  const confidential = earlier.rubric_meta.confidential === true;
  for (const rd of [...earlier.rounds].sort((a, b) => b.n - a.n)) {
    for (const f of rd.findings) {
      if (isRepeat(f)) continue; // answered as a repeat: its original is carried instead
      const ref = `${earlier.id}/${f.finding_id}`;
      const st = f.response?.status;
      // An answer is the newest decision on its point, even on a finding marked as a repeat.
      if (st) own.push({ ...toDecision(f, st, f.response!.note, ref), rubric, confidential });
      // A person signed off while this blocking finding was unanswered: settled by that person.
      else if (earlier.signoff && rd === last && f.blocking) {
        own.push({ ...toDecision(f, "signed_off", `${earlier.signoff.by}${earlier.signoff.note ? `: ${earlier.signoff.note}` : ""}`, ref), rubric, confidential });
      }
    }
  }
  // A local id ("r1.f2") names a finding of the earlier review: qualify it, as its ref is. A finding
  // answered as a repeat is not carried, so a link to it goes on to its original.
  const repeatOf = new Map(earlier.rounds.flatMap((r) => r.findings).filter((f) => f.response?.repeat_of).map((f) => [f.finding_id, f.response!.repeat_of!]));
  for (const d of own) {
    if (!d.supersedes) continue;
    let ref = d.supersedes;
    for (let hops = 0; repeatOf.has(ref) && hops < 50; hops++) ref = repeatOf.get(ref)!;
    d.supersedes = ref.startsWith("rv_") ? ref : `${earlier.id}/${ref}`;
  }
  const all = [...own, ...(earlier.request.inherited ?? []).map((d) => ({ ...d, rubric: d.rubric ?? rubric, confidential: d.confidential === true || (!d.rubric && confidential) }))];
  const items = all.slice(0, HISTORY_LIMITS.items);
  // The rubrics of every decision in the chain, kept even when the decision itself is cut: findings
  // that quote it may still be carried, so its approvals still apply.
  const rubrics = new Map<string, boolean>();
  for (const r of [...all.map((d) => ({ rubric: d.rubric ?? rubric, confidential: d.confidential === true })), { rubric, confidential }, ...(earlier.request.inherited_rubrics ?? [])]) {
    rubrics.set(r.rubric, (rubrics.get(r.rubric) ?? false) || r.confidential);
  }
  return { items, left_out: all.length - items.length + (earlier.request.inherited_left_out ?? 0), rubrics: [...rubrics].map(([r, c]) => ({ rubric: r, confidential: c })) };
}

const filled = (x: unknown) => typeof x === "string" && x.trim() !== "";
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/**
 * Whether a stored review has the shape the merge gate reads, down to each finding, reviewer and
 * recorded answer. Valid JSON is not enough: a damaged field could hide a blocker or a false pass.
 * Fields that older versions did not write (blocking flags on carried decisions, step 0 records)
 * are allowed to be missing; the gate treats their absence conservatively itself.
 */
export function gateReadable(r: Review, id: string): boolean {
  if (!isObj(r) || r.id !== id || !filled(r.state) || !filled(r.created_at) || !Array.isArray(r.rounds) || !Array.isArray(r.history) || !isObj(r.request) || !isObj(r.author)) return false;
  // A sign-off settles blockers, so a damaged one must not pass for a person's decision.
  if (r.signoff !== undefined && (!isObj(r.signoff) || !filled(r.signoff.by) || !filled(r.signoff.at) || Number.isNaN(Date.parse(r.signoff.at)) || !filled(r.signoff.from_state))) return false;
  const gitReview = Boolean((r.request as ReviewRequest).artifact?.git);
  for (const rd of r.rounds) {
    if (!isObj(rd) || !Array.isArray(rd.findings) || !Array.isArray(rd.reviewers) || !isObj(rd.snapshot) || !filled(rd.snapshot.kind)) return false;
    // A git round must still say which commit it reviewed (a git review with no change may fall back to pages).
    if (rd.snapshot.kind === "git" || (gitReview && rd.snapshot.kind !== "pages")) {
      const g = rd.snapshot.git;
      if (!isObj(g) || !filled(g.head_sha) || !filled(g.base_sha)) return false;
    }
    for (const f of rd.findings) {
      if (!isObj(f) || !filled(f.finding_id) || typeof f.blocking !== "boolean") return false;
      // Written only when true: missing is "no", anything but true or false is damage.
      if (f.over_limit !== undefined && typeof f.over_limit !== "boolean") return false;
      if (f.response !== null && f.response !== undefined && (!isObj(f.response) || !["accepted", "rejected", "deferred"].includes(f.response.status as string))) return false;
    }
    for (const run of rd.reviewers) if (!isObj(run) || !filled(run.status) || !filled(run.vendor) || !filled(run.adapter)) return false;
  }
  for (const g of r.gate ?? []) {
    const f = isObj(g) ? g.facts : null;
    const finite = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 0;
    const track = isObj(f) ? f.track : null;
    const factsOk =
      isObj(f) && Array.isArray(f.stops) && f.stops.every((x) => typeof x === "string") && Array.isArray(f.paths) && f.paths.every((x) => typeof x === "string") &&
      filled(f.rubric) && isObj(f.lock_jumps) && Object.values(f.lock_jumps).every((x) => typeof x === "boolean") &&
      // Only an answer from before min_reviewers (its saved policy says so) may lack the vendor count: it has a stop of its own instead.
      ((f.reviewer_vendors === undefined && isObj(g.policy) && !("min_reviewers" in g.policy)) || (Number.isSafeInteger(f.reviewer_vendors) && (f.reviewer_vendors as number) >= Math.min(1, f.reviewers as number) && (f.reviewer_vendors as number) <= (f.reviewers as number))) &&
      // The first 0.6 builds recorded neither of the two; one without the other is damage.
      ((f.lock_packages === undefined && f.packages === undefined) ||
        (isObj(f.lock_packages) && Object.values(f.lock_packages).every((x) => Array.isArray(x) && x.every((n) => typeof n === "string")) && packagesOk(f))) &&
      isObj(track) && finite(track.n) && finite(track.approved) && finite(track.blocking_per_round) && (track.approved as number) <= (track.n as number) &&
      ["lines", "files", "reviewers", "rounds", "open_high"].every((k) => finite(f[k]));
    if (
      !isObj(g) || !factsOk || !filled(g.head) || !filled(g.pr) || !filled(g.repo) || !/^[0-9a-f]{16}$/.test(String(g.policy_hash)) ||
      (g.answer !== "pass" && g.answer !== "person") || !filled(g.at) || Number.isNaN(Date.parse(g.at))
    ) {
      return false;
    }
  }
  if (r.gate !== undefined && !Array.isArray(r.gate)) return false;
  return true;
}

/** The package counts of a recorded answer: an answer without stops must name the packages of every lock file it covers. */
function packagesOk(f: Record<string, unknown>): boolean {
  const names = f.lock_packages as Record<string, string[]>;
  const total = Object.values(names).reduce((n, x) => n + x.length, 0);
  const changed = Object.values(names).filter((x) => x.length).length;
  if (!Number.isSafeInteger(f.packages) || (f.packages as number) < 0 || (f.packages as number) > total) return false;
  if ((f.stops as string[]).length) return true; // a lock file without a usable record is one of the stops
  return Object.keys(f.lock_jumps as object).every((l) => Object.hasOwn(names, l)) && (f.packages as number) >= changed; // at least one in each file that names any
}

/** Marks reviewers failed whose saved answer asks for changes but names none (versions before 0.7.1 kept them as done). */
function failUnusable(round: Round, roundDir: string): void {
  for (const run of round.reviewers) {
    if (run.status !== "done" || run.verdict !== "changes_requested") continue;
    let error: string | null;
    try {
      const saved = ReviewerOutput.parse(JSON.parse(readFileSync(path.join(roundDir, `${run.name}.json`), "utf8")));
      error = asksWithoutFindings(saved) ? "asked for changes without naming any" : null;
    } catch {
      error = "asked for changes, but its saved answer is missing or damaged";
    }
    if (error) Object.assign(run, { status: "failed", verdict: null, error });
  }
}

export class Engine {
  readonly store: Store;
  /** Rounds running in this process, keyed by review id. */
  private running = new Map<string, Promise<void>>();
  /** Aborts the reviewer processes of a running round (review_cancel). */
  private aborts = new Map<string, AbortController>();

  constructor(readonly config: Config) {
    this.store = new Store(config.storage.documents);
  }

  /**
   * opts.snapshotWaitSeconds: the most this call may spend on page screenshots before returning the
   * review id (an MCP call's remaining budget); snapshot_wait_seconds from config if lower.
   */
  async submit(input: SubmitRequest, author: AuthorInfo, waitSeconds = 0, opts: { snapshotWaitSeconds?: number } = {}): Promise<Review> {
    // Checks that need no files come first: nothing is written for a request that cannot run.
    const text = input.artifact?.text;
    if (text && (input.artifact?.path || input.artifact?.git)) throw new Error("Give the document as a path, as text or a git change, only one of them.");
    if (input.artifact?.path && input.artifact.git) throw new Error("Give either a document path or a git change, not both.");
    input.pages.forEach(checkPageUrl);
    const inlineDocs = [...(text ? [text] : []), ...(input.related ?? []).filter(isInline)];
    inlineDocs.forEach(inlineName);
    const rubric = loadRubric(input.rubric, this.config.rubric_paths, this.config.rubric_packs);
    // Approvals as they are on disk now: a session may have started before one was revoked.
    const allowed = this.allowedReviewers(input.rubric, rubric.meta, this.currentConfig());
    const { specs, notes } = this.pickReviewers(input.reviewers, author, allowed);
    const runs = specs.map((spec) => this.planRun(spec, rubric.meta, input.stage));
    // v0.4: decisions from the followed review are copied once, now, and never read from it again.
    const carried = input.follows ? this.inheritFrom(input.follows, artifactKind(input), specs.map((x) => x.name)) : null;
    if (carried) {
      notes.push(
        `Follows ${input.follows}: ${carried.items.length} earlier decision(s) passed to the reviewers${carried.left_out ? `, ${carried.left_out} older one(s) left out` : ""}.`,
      );
    } else {
      const hint = this.sameNameHint(input);
      if (hint) notes.push(hint);
    }
    const id = newReviewId();
    // Documents sent as text get a file in the review folder and are reviewed like any document.
    // They are written only after the review is saved (below), so a process that stops at any
    // point leaves either nothing or a review that recovery finds and cleans up.
    // Only follows comes from the caller; what it carries is set here.
    const { inherited: _i, inherited_left_out: _l, follows: _f, ...rest } = input;
    let req: ReviewRequest = {
      ...(rest as ReviewRequest),
      ...(carried ? { follows: input.follows!, inherited: carried.items, inherited_left_out: carried.left_out, inherited_rubrics: carried.rubrics } : {}),
    };
    const inlineBase = path.join(this.store.dir(id), "source", "r1");
    if (inlineDocs.length) {
      const files = inlinePaths(inlineBase, inlineDocs);
      let i = 0;
      req = {
        ...req,
        artifact: text ? { path: files[i++], inline: true } : (input.artifact as ArtifactRef | null),
        related: (input.related ?? []).map((r) => (isInline(r) ? files[i++] : r)),
      };
    }
    const t = now();
    const review: Review = {
      id,
      kind: "document",
      created_at: t,
      updated_at: t,
      state: "submitted",
      request: { ...req, reviewers: specs },
      author,
      notes,
      rubric_meta: rubric.meta,
      rounds: [],
      history: [{ at: t, event: "submitted", detail: `${describeArtifact(req)} with rubric ${req.rubric}` }],
    };
    if (req.pages.length || inlineDocs.length) {
      // Rendering pages can take longer than a client waits for a tool call: save the review first
      // and take the snapshot in the background. A snapshot that fails within
      // snapshot_wait_seconds is an error on submit as before (nothing is kept); after that the
      // caller gets the review id, and a later snapshot error shows as a failed review.
      review.preparing = { pid: process.pid, host: os.hostname(), started_at: t };
      try {
        this.store.withLock(id, () => this.store.save(review));
      } catch (err) {
        // Not saved: no review id was given out, so nothing of it (text sent inline included) stays.
        if (!existsSync(path.join(this.store.dir(id), "review.json"))) rmSync(this.store.dir(id), { recursive: true, force: true });
        throw err;
      }
      if (inlineDocs.length) {
        try {
          mkdirSync(inlineBase, { recursive: true, mode: 0o700 });
          writeInline(inlineBase, inlineDocs);
        } catch (err) {
          // No id was given out yet: the review goes, unless a cancel got there first.
          this.store.withLock(id, () => {
            if (this.store.load(id).state !== "canceled") rmSync(this.store.dir(id), { recursive: true, force: true });
          });
          this.dropUnusedSources(id);
          throw err;
        }
      }
      const outcome: Promise<unknown> = this.startRound(review, runs, "prepared").then(
        () => null,
        (err: unknown) => err ?? new Error("snapshot failed"),
      );
      // Waiters get a promise that settles when the round (not just the snapshot) is over.
      const tracked: Promise<void> = outcome
        .then(() => (this.running.get(id) !== tracked ? this.running.get(id) : undefined))
        .finally(() => {
          if (this.running.get(id) === tracked) this.running.delete(id);
        });
      this.running.set(id, tracked);
      const TIMEOUT = Symbol("timeout");
      let timer: NodeJS.Timeout | undefined;
      const first = await Promise.race([outcome, new Promise((r) => (timer = setTimeout(r, Math.max(0, Math.min(this.config.snapshot_wait_seconds, opts.snapshotWaitSeconds ?? Infinity)) * 1000, TIMEOUT)))]);
      clearTimeout(timer);
      if (first === TIMEOUT) {
        void outcome.then((err) => err && this.recordPrepareError(id, err));
      } else if (first) {
        await tracked;
        // A cancel recorded meanwhile (another process) is kept: only an untouched review is removed.
        // Checked and removed under the review's lock, so a cancel from another process lands either
        // before (kept) or after (the review is already gone), never in between.
        try {
          this.store.withLock(id, () => {
            if (this.store.load(id).state !== "canceled") rmSync(this.store.dir(id), { recursive: true, force: true });
          });
        } catch {
          /* already gone */
        }
        throw first;
      }
    } else {
      await this.startRound(review, runs, "new");
    }
    if (waitSeconds > 0) await this.waitFor(id, waitSeconds);
    return this.get(id);
  }

  /** The background snapshot of a new review failed: the review fails with the reason. */
  private recordPrepareError(id: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    try {
      this.store.update(id, (r) => {
        r.preparing = null;
        if (r.state !== "submitted") return; // canceled meanwhile
        r.state = "failed";
        r.history.push({ at: now(), event: "failed", detail: `snapshot: ${message}` });
        r.notes.push(`The snapshot failed: ${message}`);
      });
    } catch (e) {
      console.error(`review-bus: snapshot of ${id} failed (${message}) and could not be recorded: ${(e as Error).message}`);
    }
    this.dropUnusedSources(id);
  }

  /**
   * Cleanup that a stopped process may have left undone, retried on every look at the review:
   * a failed or canceled review with no round keeps no text or snapshot; a review with rounds keeps
   * only the text its rounds and request name, plus attempts whose process is still alive.
   */
  private pruneSources(review: Review): void {
    const dir = this.store.dir(review.id);
    if (!review.rounds.length) {
      if ((review.state === "failed" || review.state === "canceled") && readdirSync(dir).some((f) => f === "source" || f.startsWith(".staging-") || /^r\d+$/.test(f))) {
        this.dropUnusedSources(review.id);
      }
      return;
    }
    const sources = path.join(dir, "source");
    if (!existsSync(sources)) return;
    const orphans = (r: Review) => {
      const used = new Set<string>();
      const note = (p: string | undefined) => {
        const rel = p ? path.relative(sources, p) : "";
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) used.add(rel.split(path.sep)[0]);
      };
      note(r.request.artifact?.path);
      (r.request.related ?? []).forEach(note);
      for (const rd of r.rounds) {
        note(rd.snapshot.source_path);
        (rd.snapshot.related ?? []).forEach((x) => note(x.source_path));
      }
      return readdirSync(sources).filter((f) => {
        if (used.has(f)) return false;
        // An attempt by this process or another live one may still record its round (its own
        // failure path removes it otherwise); only a dead process's attempt is an orphan.
        const pid = Number(f.match(/^r\d+-(\d+)-/)?.[1] ?? 0);
        return !(pid && (pid === process.pid || processAlive(pid)));
      });
    };
    if (!orphans(review).length) return;
    try {
      this.store.withLock(review.id, () => {
        for (const f of orphans(this.store.load(review.id))) rmSync(path.join(sources, f), { recursive: true, force: true });
      });
    } catch {
      /* busy or gone: tried again next time */
    }
  }

  /**
   * Text sent inline is kept only for a review that has a round (a resubmit without new text reads
   * it again). A review whose first snapshot failed or was canceled has none: its text goes.
   */
  private dropUnusedSources(id: string): void {
    try {
      // Under the lock: a live process publishes a round and records it in one locked step, so a
      // round folder seen here with no round recorded is one nobody will record.
      this.store.withLock(id, () => {
        if (this.store.load(id).rounds.length) return;
        // With no round there is nothing to resubmit: the text, any half-made snapshot and a round
        // folder moved into place by a process that stopped before saving it all go.
        const dir = this.store.dir(id);
        for (const f of readdirSync(dir)) {
          if (f === "source" || f.startsWith(".staging-") || /^r\d+$/.test(f)) rmSync(path.join(dir, f), { recursive: true, force: true });
        }
      });
    } catch {
      /* the review is gone */
    }
  }

  /**
   * Snapshots the artifact as round n+1, saves, and runs the reviewers in the background.
   * mode "new": the review is saved here for the first time; "prepared": it was saved already (state
   * submitted, snapshot taken in the background); "resubmit": the next round of an answered review.
   * note, if given, is saved with the round in the same step, so it exists exactly when the round does.
   */
  private async startRound(
    review: Review,
    runs: ReviewerRun[],
    mode: "new" | "prepared" | "resubmit",
    rubricMeta: Record<string, unknown> = review.rubric_meta,
    note?: string,
  ): Promise<void> {
    const isNew = mode === "new";
    const n = review.rounds.length + 1;
    const t = now();
    // Each attempt builds its round in a private staging folder (relative paths stay r<n>/...).
    // It is moved into place under the lock, so two racing resubmits never touch each other's files.
    // Owner-only before the snapshot writes anything (a slow conversion leaves files there a while).
    const reviewDir = this.store.ensureDir(review.id);
    const staging = path.join(reviewDir, `.staging-${process.pid}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`);
    const dropStaging = () => rmSync(staging, { recursive: true, force: true });
    let snapshot;
    try {
      // Hidden paths as they are in the config now, like approvals: a session may be older than an entry.
      const current = this.currentConfig();
      const rubric = loadRubric(review.request.rubric, current.rubric_paths, current.rubric_packs).file;
      snapshot = await snapshotRound(review.request.artifact, review.request.pages, staging, n, this.config.browser, review.request.related ?? [], { rules: current.hidden_paths, rubric });
    } catch (err) {
      dropStaging();
      // A new review that never got saved leaves nothing behind.
      if (isNew && !existsSync(path.join(reviewDir, "review.json"))) rmSync(reviewDir, { recursive: true, force: true });
      throw err;
    }
    // Called under the lock, after checking the saved review has exactly n-1 rounds. A folder for
    // round n that the saved review does not reference is left by an attempt that stopped between
    // moving its files and saving: remove it, or every retry would be blocked.
    const publish = () => {
      rmSync(this.store.roundDir(review.id, n), { recursive: true, force: true });
      renameSync(path.join(staging, `r${n}`), this.store.roundDir(review.id, n));
    };
    const addRound = (r: Review) => {
      const prev = r.rounds.at(-1);
      if (prev && prev.snapshot.sha256 === snapshot.sha256) {
        r.history.push({ at: t, event: "note", detail: `round ${n} document is unchanged since round ${prev.n}` });
      }
      r.request.artifact = review.request.artifact;
      // The runner's clock starts when reviewers are dispatched, not when the snapshot started
      // (page capture can be long): other processes judge an old runner as gone by this time.
      const dispatched = now();
      r.rounds.push({
        n,
        started_at: t,
        finished_at: null,
        runner: { pid: process.pid, host: os.hostname(), started_at: dispatched },
        // A rubric may set its own limit (contracts carry more must-fix points than a blog post).
        policy: { ...this.config.policy, ...rubricLimit(rubricMeta) },
        snapshot,
        reviewers: runs,
        findings: [],
      });
      r.state = "in_review";
      r.history.push({ at: t, event: "round_started", detail: `round ${n}` });
      if (note) r.notes.push(note);
      const kept = snapshot.git?.hidden;
      if (kept?.changed) {
        r.notes.push(
          `Round ${n}: ${kept.changed} changed file(s) were kept from all reviewers by hidden_paths: under such a path, moved from or to one, or with the content of a file there. This review says nothing about them.`,
        );
      }
      // Notes are in the report, which the inbox shows to whoever claims the work: no names here (see hiddenForAuthor).
      const unmatched = "A path in hidden_paths matches no file of this project: check its spelling; rb hidden <folder> shows which. (Files git ignores never go to reviewers and need no entry.)";
      if (kept?.unmatched.length && !r.notes.includes(unmatched)) r.notes.push(unmatched);
      const unshown = snapshot.git?.only_left_out;
      if (unshown?.length) {
        r.notes.push(
          `Round ${n}: NOT A FULL REVIEW unless a reviewer opened the files. The prompt showed nothing of this change: the diffs of all its files (${unshown.slice(0, 5).join(", ")}${unshown.length > 5 ? ` and ${unshown.length - 5} more` : ""}) were left out as lock or binary files, with no summary. An approval does not mean the change was read.`,
        );
      }
    };
    try {
      if (isNew) {
        addRound(review);
        try {
          this.store.withLock(review.id, () => {
            publish();
            this.store.save(review);
          });
        } catch (err) {
          // Never saved, so no review id was given out: remove everything written for it.
          if (!existsSync(path.join(reviewDir, "review.json"))) rmSync(reviewDir, { recursive: true, force: true });
          throw err;
        }
      } else {
        // Another process may have changed the review while the snapshot was taken.
        const expected: ReviewState[] = mode === "prepared" ? ["submitted"] : RESUBMITTABLE;
        let published = false;
        try {
          this.store.update(review.id, (r) => {
            if (r.rounds.length !== n - 1 || !expected.includes(r.state)) {
              throw new Error(`Review ${review.id} changed while round ${n} was being prepared (now ${r.state}, round ${r.rounds.length}). Nothing was started.`);
            }
            publish();
            published = true;
            addRound(r);
            r.preparing = null;
          });
        } catch (err) {
          // Moved into place but not recorded (the save failed): take the round's files back out,
          // unless another attempt has recorded a round n meanwhile.
          if (published) {
            try {
              this.store.withLock(review.id, () => {
                if (this.store.load(review.id).rounds.length < n) rmSync(this.store.roundDir(review.id, n), { recursive: true, force: true });
              });
            } catch {
              /* left for the next attempt, which removes an unrecorded round folder before it moves its own */
            }
          }
          throw err;
        }
      }
    } finally {
      dropStaging(); // empty after a successful move; the whole attempt after a failed one
    }

    const abort = new AbortController();
    this.aborts.set(review.id, abort);
    // Errors outside a reviewer (writing the prompt, a full disk) must not crash the server process,
    // which may be running other reviews: record them on the round instead.
    const job = this.runRound(review.id, n, abort.signal)
      .catch((err) => this.recordRoundError(review.id, n, err, abort))
      .finally(() => {
      this.running.delete(review.id);
      this.aborts.delete(review.id);
    });
    this.running.set(review.id, job);
  }

  /**
   * Records the author's answers to findings of the latest round. With resubmit, starts the next
   * round on a fresh snapshot; without, closes the review once every blocking finding is answered.
   */
  async respond(
    id: string,
    responses: ResponseInput[],
    opts: { resubmit: boolean; artifact?: string | InlineDoc; changes?: TextChange[]; waitSeconds?: number },
  ): Promise<{ review: Review; unanswered: string[] }> {
    if (opts.changes && !opts.resubmit) throw new Error("changes need resubmit: true (they make the next version).");
    if (opts.changes && opts.artifact) throw new Error("Give either artifact or changes, not both.");
    const before = this.get(id); // marks a round cut off by a dead process as failed
    // Edits are checked before any answer is saved: a refused edit leaves the review as it was.
    // The edits are made against this round; if another call moves the review on first, they are refused.
    const editedRound = opts.changes ? (before.rounds.at(-1)?.n ?? null) : null;
    // The author's own file (the latest version given as a path, not as text): review-bus never writes to it.
    const ownDir = path.resolve(this.store.dir(id)) + path.sep;
    const authorFile = opts.changes
      ? ([...before.rounds].reverse().map((rd) => rd.snapshot?.source_path).find((p) => p && !path.resolve(p).startsWith(ownDir)) ?? null)
      : null;
    if (opts.resubmit && (opts.changes || !opts.artifact)) {
      // The next version comes from what review-bus kept: the file that came from may be hidden by now.
      const hidden = hiddenOrigin(before.rounds.map((rd) => rd.snapshot), this.currentConfig().hidden_paths, this.store.dir(id));
      if (hidden) throw new Error(`${hidden}. Nothing was sent.`);
    }
    if (opts.changes && before.rounds.length) {
      opts = { ...opts, artifact: changedVersion(before, this.store.dir(id), opts.changes), changes: undefined };
    }
    let unanswered: string[] = [];
    let closeRefused: string | null = null;
    // Answers, checks and (without resubmit) closing happen in one locked step.
    const review = this.store.update(id, (r) => {
      if (r.state === "submitted") throw new Error(`Review ${id} is still being prepared (taking the snapshot). Wait for the result first.`);
      if (!r.rounds.length) throw new Error(`Review ${id} failed before its first round (${r.notes.at(-1) ?? r.state}). Submit the work again as a new review.`);
      const round = r.rounds.at(-1)!;
      if (editedRound !== null && round.n !== editedRound) {
        throw new Error(`Review ${id} moved on to round ${round.n} while the changes were made against round ${editedRound}. Nothing was saved; send the changes again against round ${round.n}.`);
      }
      if (r.state === "in_review") throw new Error(`Review ${id} is still in review (round ${round.n}). Wait for the result first.`);
      if (r.state === "canceled") throw new Error(`Review ${id} is canceled.`);
      const t = now();
      // The decisions this round's reviewers were shown: what a "repeat" answer may name (v0.4).
      let targets: Map<string, Decision> | null = null;
      for (const x of responses) {
        const f = round.findings.find((y) => y.finding_id === x.finding_id);
        if (!f) {
          const older = r.rounds.some((rd) => rd.findings.some((y) => y.finding_id === x.finding_id));
          throw new Error(`Finding ${x.finding_id} is not in round ${round.n}${older ? " (it belongs to an earlier round)" : ""}.`);
        }
        const note = (x.note ?? "").trim();
        if (x.status === "repeat") {
          const ref = (x.repeat_of ?? "").trim();
          if (!ref) throw new Error(`Answering ${x.finding_id} as a repeat needs repeat_of: the id of the earlier finding it repeats.`);
          targets ??= repeatTargets(r.rounds, round.n, historyFor(r.rounds, round.n, r.request.inherited ?? [], r.request.inherited_left_out ?? 0), r.request.inherited ?? []);
          const d = targets.get(ref);
          if (!d) {
            throw new Error(`${x.finding_id}: ${ref} is not one of the rejected, deferred or settled findings shown to round ${round.n}'s reviewers. Nothing was saved.`);
          }
          f.response = { status: "rejected", note: `Repeat of ${d.ref}${d.reason ? `: ${d.reason}` : ""}`, at: t, repeat_of: d.ref };
          continue;
        }
        if (x.status === "rejected" && !note) throw new Error(`Rejecting ${x.finding_id} needs a reason in note.`);
        // repeat_of with another answer: the same point as an earlier finding, which this answer
        // supersedes (an acceptance then stops the older rejection from softening it later).
        let supersedes: string | undefined;
        if (x.repeat_of?.trim()) {
          const ref = x.repeat_of.trim();
          const known = r.rounds.some((rd) => rd.n < round.n && rd.findings.some((y) => y.finding_id === ref)) || (r.request.inherited ?? []).some((d) => d.ref === ref);
          if (!known) throw new Error(`${x.finding_id}: repeat_of ${ref} is not an earlier finding of this review or a decision it carries. Nothing was saved.`);
          supersedes = ref;
        }
        f.response = { status: x.status, note, at: t, ...(supersedes ? { supersedes } : {}) };
      }
      if (responses.length) {
        r.history.push({ at: t, event: "responded", detail: responses.map((x) => `${x.finding_id} ${x.status}`).join(", ") });
      }
      unanswered = round.findings.filter((f) => f.blocking && !f.response).map((f) => f.finding_id);
      if (opts.resubmit) return; // checked below; the answers are saved either way
      // The same for a round that was finished before 0.7.1 and is closed only now.
      failUnusable(round, this.store.roundDir(id, round.n));
      const failed = round.reviewers.filter((x) => x.status === "failed").map((x) => x.label);
      if (r.state === "changes_requested" && !unanswered.length && failed.length) {
        // The answers are kept, but an incomplete review cannot be closed as approved.
        r.history.push({ at: now(), event: "note", detail: `not closed: reviewer(s) ${failed.join(", ")} failed in round ${round.n}` });
        closeRefused = `Round ${round.n} is incomplete: reviewer(s) ${failed.join(", ")} failed. Resubmit to run them again, or a person signs off with rb signoff.`;
        return;
      }
      if (r.state === "changes_requested" && !unanswered.length) {
        const accepted = round.findings.filter((f) => f.blocking && f.response?.status === "accepted").length;
        r.state = r.rubric_meta.require_signoff === true ? "awaiting_signoff" : "approved";
        r.history.push({
          at: now(),
          event: "closed_by_author",
          detail: `all blocking findings answered, state ${r.state}${accepted ? `; ${accepted} accepted finding(s) not re-reviewed` : ""}`,
        });
        if (accepted) r.notes.push(`Round ${round.n}: ${accepted} accepted blocking finding(s) were closed without a re-review.`);
      }
    });
    if (closeRefused) throw new Error(closeRefused);
    if (!opts.resubmit) return { review, unanswered };

    const round = review.rounds.at(-1)!;
    if (review.state === "escalated") throw new Error(`Review ${id} is escalated after ${round.n} rounds. A person decides with rb signoff.`);
    if (!RESUBMITTABLE.includes(review.state)) throw new Error(`Review ${id} is ${review.state}; submit a new review instead of resubmitting.`);
    if (unanswered.length) throw new Error(`Answer every blocking finding before resubmitting. Unanswered: ${unanswered.join(", ")}.`);
    // The cap the last round ran under decides, as it decided between escalated and changes_requested.
    const maxRounds = (round.policy ?? this.config.policy).max_rounds;
    if (round.n >= maxRounds) throw new Error(`Review ${id} has used all ${maxRounds} rounds.`);
    const rubric = loadRubric(review.request.rubric, this.config.rubric_paths, this.config.rubric_packs);
    // Approvals can change between rounds: check the reviewers against the config on disk now (SPEC 9).
    const current = this.currentConfig();
    const allowed = this.allowedReviewers(review.request.rubric, rubric.meta, current);
    for (const spec of review.request.reviewers) {
      if (!current.adapters[spec.name] || !this.config.adapters[spec.name]) throw new Error(`Reviewer "${spec.name}" is no longer configured. Submit a new review.`);
      if (allowed && !allowed.includes(spec.name)) {
        throw new Error(`Reviewer "${spec.name}" is no longer approved for ${review.request.rubric} (approved: ${allowed.join(", ")}). Nothing was sent. Submit a new review.`);
      }
    }
    // Carried decisions: their rubrics' approvals are checked again too (v0.4).
    const carriedBlock = this.unapprovedFor(carriedSources(review), review.request.reviewers.map((x) => x.name));
    if (carriedBlock) throw new Error(`${carriedBlock}. Nothing was sent. Submit a new review.`);
    const runs = review.request.reviewers.map((spec) => this.planRun(spec, rubric.meta, review.request.stage));
    // A new document path replaces the old one; git changes and pages are simply captured again.
    // A document sent as text gets its new version as text (or a path); the old text is kept in its round's snapshot.
    let written: string | null = null;
    if (opts.artifact) {
      if (!review.request.artifact?.path) throw new Error("artifact can only be changed for document reviews; git changes and pages are captured again on resubmit.");
      if (!isInline(opts.artifact)) review.request.artifact = { path: opts.artifact };
    }
    // Saved with the new round: the author's file does not get edits sent as changes.
    const changesNote =
      editedRound === null
        ? undefined
        : authorFile
          ? `Round ${round.n + 1} was made from changes and kept as text; \`${authorFile}\` is unchanged. Make the same edits there if you keep using that file.`
          : `Round ${round.n + 1} was made from changes and kept as text. If you keep this document in a file of your own, make the same edits there.`;
    // The new round's blocking limit comes from the rubric as it is now (max_blocking may have changed).
    try {
      if (isInline(opts.artifact)) {
        inlineName(opts.artifact); // checked before a folder is made
        // A folder made for this attempt alone (mkdtemp): racing resubmits never share one.
        const sources = path.join(this.store.ensureDir(id), "source");
        mkdirSync(sources, { recursive: true, mode: 0o700 });
        written = mkdtempSync(path.join(sources, `r${round.n + 1}-${process.pid}-`)); // the pid lets recovery tell a live attempt from a dead one
        review.request.artifact = { path: writeInline(written, [opts.artifact])[0], inline: true };
      }
      await this.startRound(review, runs, "resubmit", rubric.meta, changesNote);
    } catch (err) {
      if (written) rmSync(written, { recursive: true, force: true });
      throw err;
    }
    if (opts.waitSeconds) await this.waitFor(id, opts.waitSeconds);
    return { review: this.get(id), unanswered: [] };
  }

  /** The decisions a new review carries from the one it follows (v0.4), checked before anything is saved. */
  private inheritFrom(followId: string, kind: ReturnType<typeof artifactKind>, reviewers: string[]): ReturnType<typeof decisionsOf> {
    if (!/^rv_[0-9a-z]{26}$/.test(followId)) throw new Error(`follows: "${followId}" is not a review id.`);
    if (!existsSync(path.join(this.store.dir(followId), "review.json"))) throw new Error(`follows: review ${followId} was not found.`);
    const earlier = this.get(followId);
    if (!FOLLOWABLE.includes(earlier.state)) {
      throw new Error(`follows: review ${followId} is ${earlier.state}; only a closed review (approved, awaiting sign-off or escalated) can be followed.`);
    }
    const theirs = artifactKind(earlier.request);
    if (theirs !== kind) throw new Error(`follows: review ${followId} reviewed ${theirs === "git" ? "a git change" : theirs === "pages" ? "pages" : "a document"}, not ${kind === "git" ? "a git change" : kind === "pages" ? "pages" : "a document"}.`);
    const carried = decisionsOf(earlier);
    // Confidential now counts too, and is kept with the carried rubrics: a later change to the rubric
    // never lifts it for this review or the ones that follow it. One config read for all of it.
    const current = this.currentConfig();
    carried.rubrics = carried.rubrics.map((x) => {
      try {
        return { ...x, confidential: x.confidential || loadRubric(x.rubric, current.rubric_paths, current.rubric_packs).meta.confidential === true };
      } catch {
        return { ...x, confidential: true };
      }
    });
    // Carried claims and reasons quote the earlier work: every reviewer of the new review must be
    // approved for each rubric they come from (a confidential rubric's approvals still apply).
    const blocked = this.unapprovedFor(carried.rubrics, reviewers, current);
    if (blocked) throw new Error(`follows: ${blocked}. Nothing was saved.`);
    return carried;
  }

  /**
   * Null when every name may see decisions made under their rubrics; else why not. A rubric that no
   * longer loads counts as restricted to nobody (fail closed).
   */
  private unapprovedFor(sources: { rubric?: string; confidential?: boolean }[], names: string[], current: Config = this.currentConfig()): string | null {
    for (const rubric of new Set(sources.map((d) => d.rubric).filter((r): r is string => Boolean(r)))) {
      // Confidential if it was when the decision was made, or is now: a later change never lifts it.
      const wasConfidential = sources.some((d) => d.rubric === rubric && d.confidential === true);
      let allowed: string[] | null;
      try {
        const meta = loadRubric(rubric, current.rubric_paths, current.rubric_packs).meta;
        allowed = this.allowedReviewers(rubric, { ...meta, confidential: meta.confidential === true || wasConfidential }, current);
      } catch (err) {
        return `decisions from rubric ${rubric} cannot be checked (${(err as Error).message})`;
      }
      const not = names.filter((x) => allowed && !allowed.includes(x));
      if (not.length) return `${not.join(", ")} ${not.length === 1 ? "is" : "are"} not approved for ${rubric}, whose decisions would be carried`;
    }
    return null;
  }

  /**
   * A note when a recent closed review had a document of the same file name (v0.4): the agent may
   * pass follows. Never links on its own. Reads at most the 100 newest reviews, without side effects.
   */
  private sameNameHint(input: SubmitRequest): string | null {
    const name = input.artifact?.text ? inlineName(input.artifact.text) : input.artifact?.path ? path.basename(input.artifact.path) : null;
    if (!name || !existsSync(this.store.root)) return null;
    const since = Date.now() - 30 * 24 * 3600 * 1000;
    const dirs = readdirSync(this.store.root).filter((d) => /^rv_[0-9a-z]{26}$/.test(d)).sort().reverse().slice(0, 100);
    for (const d of dirs) {
      let r: Review;
      try {
        r = this.store.load(d);
      } catch {
        continue;
      }
      if (Date.parse(r.created_at) < since) break;
      const p = r.request.artifact?.path;
      if (!p || !FOLLOWABLE.includes(r.state) || path.basename(p) !== name) continue;
      return `${r.id} reviewed a file of the same name (${name}) on ${r.created_at.slice(0, 10)}; pass follows: "${r.id}" to carry its decisions.`;
    }
    return null;
  }

  /** A person approves a review that awaits sign-off or was escalated. */
  /** Where the owner records what really happened to pull requests (shadow mode). */
  private get outcomesFile(): string {
    return path.join(this.store.root, "gate-outcomes.jsonl");
  }

  /**
   * The merge gate for a pull request, with the values CI read from it. The answer, with the facts
   * it was computed from, is recorded in the review. The gate's settings are read again from the
   * config file, so a tuned policy applies without a restart.
   */
  gate(input: GateRequest): GateRecord {
    for (const [k, v] of Object.entries(input)) if (typeof v !== "string" || !v.trim()) throw new Error(`The gate needs ${k}.`);
    // Only the address without a user, password or query is ever stored or printed.
    const repo = plainRemote(input.repo);
    if (!repo) throw new Error("The gate needs a repository address.");
    const req = { ...input, repo };
    const { gate: config, hidden_paths } = this.currentConfig();
    const review = this.get(req.review_id);
    const { reviews, unreadable } = this.gateScan();
    const facts = gateFacts(req, review, reviews, (id) => this.store.dir(id), unreadable, hidden_paths);
    const record: GateRecord = { at: now(), repo, pr: req.pr, target: req.target, target_sha: req.target_sha, head: req.head, author: req.author, facts, ...decide(facts, config), policy: config };
    this.store.update(req.review_id, (r) => {
      r.gate = [...(r.gate ?? []), record];
      r.history.push({ at: record.at, event: "gate", detail: `${record.mode} ${record.answer}, score ${record.score}, PR ${record.pr} head ${record.head.slice(0, 12)}` });
    });
    return record;
  }

  /**
   * Every review in the store for the gate, and the review folders that could not be read: the gate
   * cannot rule out that one of those belongs to the pull request.
   */
  private gateScan(): { reviews: Review[]; unreadable: string[] } {
    const reviews: Review[] = [];
    const unreadable: string[] = [];
    if (!existsSync(this.store.root)) return { reviews, unreadable };
    for (const d of readdirSync(this.store.root).filter((x) => /^rv_[0-9a-z]{26}$/.test(x))) {
      try {
        const r = this.store.load(d);
        // Valid JSON is not enough: a review the gate reads must have the shape it reads.
        if (gateReadable(r, d)) reviews.push(r);
        else unreadable.push(d);
      } catch {
        unreadable.push(d);
      }
    }
    return { reviews, unreadable };
  }

  /** The owner's record of what happened to a pull request: merged, fixed (it needed changes) or rejected. */
  gateOutcome(repo: string, pr: string, head: string, outcome: Outcome): void {
    if (!["merged", "fixed", "rejected"].includes(outcome)) throw new Error("The outcome is merged, fixed or rejected.");
    for (const [k, v] of Object.entries({ repo, pr, head })) if (!v?.trim()) throw new Error(`Recording an outcome needs ${k}.`);
    // The full commit id: answers are stored with it, and a shortened id would match none of them.
    if (!FULL_COMMIT.test(head)) throw new Error(`--head must be the full commit id (40 or 64 hex characters), not ${head}.`);
    const plain = plainRemote(repo);
    if (!plain) throw new Error("Recording an outcome needs a repository address.");
    mkdirSync(this.store.root, { recursive: true });
    recordOutcome(this.outcomesFile, { at: now(), repo: plain, pr, head, outcome });
  }

  /** Recorded answers next to recorded outcomes, and the counts of passes and false passes under the current policy. */
  gateHistory(replay: boolean) {
    const { reviews, unreadable } = this.gateScan();
    return history(reviews, readOutcomes(this.outcomesFile), this.currentConfig().gate, replay, unreadable);
  }

  signoff(id: string, by: string, note: string): Review {
    if (!by.trim()) throw new Error("Sign-off needs the person's name in by.");
    this.get(id);
    return this.store.update(id, (review) => {
      if (review.state !== "awaiting_signoff" && review.state !== "escalated") {
        throw new Error(`Review ${id} is ${review.state}; only awaiting_signoff or escalated reviews can be signed off.`);
      }
      const t = now();
      review.signoff = { by: by.trim(), note: note.trim(), at: t, from_state: review.state };
      review.history.push({ at: t, event: "signed_off", detail: `by ${by.trim()} from ${review.state}${note.trim() ? `: ${note.trim()}` : ""}` });
      review.state = "approved";
    });
  }

  /** Cancels a review. The process running its round (this one or another) stops the reviewers. */
  cancel(id: string): Review {
    this.get(id);
    const review = this.store.update(id, (r) => {
      if (FINAL.includes(r.state)) throw new Error(`Review ${id} is already ${r.state}.`);
      r.state = "canceled";
      r.history.push({ at: now(), event: "canceled" });
    });
    this.aborts.get(id)?.abort();
    this.dropUnusedSources(id); // canceled before its first round: text sent inline is not kept
    return review;
  }

  /** Most recent first. */
  list(state?: ReviewState, limit = 50): Review[] {
    if (!existsSync(this.store.root)) return [];
    return readdirSync(this.store.root)
      .filter((d) => /^rv_[0-9a-z]{26}$/.test(d) && existsSync(path.join(this.store.root, d, "review.json")))
      .sort()
      .reverse()
      .map((d) => this.get(d))
      .filter((r) => !state || r.state === state)
      .slice(0, limit);
  }

  /**
   * SPEC 8a: default reviewers must be a different vendor than the author. Explicitly named
   * same-vendor reviewers are allowed but noted.
   */
  /**
   * SPEC 9: reviewers approved for this rubric, or null when any reviewer may see it.
   * A rubric marked `confidential: true` refuses to run until config lists its reviewers.
   */
  private allowedReviewers(rubricName: string, meta: Record<string, unknown>, config: Config = this.config): string[] | null {
    // A pack's rubric ("client/contract-b2b") falls back to the approvals for its base name.
    const list = config.allowed_reviewers[rubricName] ?? config.allowed_reviewers[baseName(rubricName)];
    if (list) return list;
    if (meta.confidential === true) {
      throw new Error(
        `Rubric "${rubricName}" is confidential. List the reviewers approved for it in review-bus.config.json, ` +
          `for example "allowed_reviewers": {"${rubricName}": ["codex", "claude"]}.`,
      );
    }
    return null;
  }

  /**
   * The config as it is on disk now, for decisions about what may be sent where (approvals can be
   * revoked while a server keeps running). Fails closed: if the file cannot be read, nothing is sent.
   * A server that started without a config file looks for one each time: the first may be made later.
   */
  private currentConfig(): Config {
    try {
      return this.config.config_file ? loadConfig(this.config.config_file) : loadConfig();
    } catch (err) {
      throw new Error(`Could not re-read ${this.config.config_file ?? "the config"}, so nothing was sent: ${(err as Error).message}`);
    }
  }

  private configOrError(): Config | Error {
    try {
      return this.currentConfig();
    } catch (err) {
      return err as Error;
    }
  }

  private pickReviewers(
    requested: ReviewerSpec[],
    author: AuthorInfo,
    allowed: string[] | null = null,
  ): { specs: ReviewerSpec[]; notes: string[] } {
    const notes: string[] = [];
    const known = Object.keys(this.config.adapters);
    const check = (name: string) => {
      if (!this.config.adapters[name]) throw new Error(`Unknown reviewer "${name}". Configured: ${known.join(", ") || "(none)"}`);
    };
    if (!author.vendor && author.vendor_source !== "person") notes.push(`Author vendor unknown${author.client ? ` (MCP client "${author.client}")` : ""}.`);

    if (requested.length) {
      requested.forEach((s) => check(s.name));
      // One run per reviewer name: runs share file names and status by name, and two runs of one
      // adapter would overwrite each other's answer.
      const dup = requested.map((s) => s.name).find((n, i, all) => all.indexOf(n) !== i);
      if (dup) throw new Error(`Reviewer "${dup}" is named twice. To compare two models, configure a second adapter (for example "codex-fast") and name both.`);
      const refused = requested.filter((s) => allowed && !allowed.includes(s.name)).map((s) => s.name);
      if (refused.length) throw new Error(`Reviewer(s) ${refused.join(", ")} are not approved for this rubric. Approved: ${allowed!.join(", ")}.`);
      for (const s of requested) {
        const vendor = this.config.adapters[s.name].vendor;
        if (author.vendor && vendor === author.vendor) notes.push(`Reviewer "${s.name}" is the same vendor as the author (${vendor}).`);
      }
      return { specs: requested, notes };
    }

    const defaults = this.config.default_reviewers;
    if (!defaults.length) throw new Error("No reviewers given and no default_reviewers in config.");
    defaults.forEach(check);
    const approved = allowed ? defaults.filter((n) => allowed.includes(n)) : defaults;
    if (!approved.length) throw new Error(`None of default_reviewers (${defaults.join(", ")}) is approved for this rubric. Approved: ${allowed!.join(", ")}.`);
    const picked = author.vendor ? approved.filter((n) => this.config.adapters[n].vendor !== author.vendor) : approved;
    if (!picked.length) {
      throw new Error(
        `No default reviewer from a different vendor than the author (${author.vendor}). ` +
          `default_reviewers: ${defaults.join(", ")}. Add one to default_reviewers or name reviewers explicitly.`,
      );
    }
    return { specs: picked.map((name) => ({ name })), notes };
  }

  private planRun(spec: ReviewerSpec, rubricMeta: Record<string, unknown>, stage: ReviewRequest["stage"]): ReviewerRun {
    const cfg = this.config.adapters[spec.name];
    const r = resolveModelEffort(spec, cfg, rubricMeta, stage);
    checkEffort(cfg.type, r.effort, spec.name);
    return {
      name: spec.name,
      adapter: cfg.type,
      vendor: cfg.vendor,
      model: r.model,
      model_reported: false,
      model_source: r.model_source,
      model_requested: r.model,
      effort: r.effort,
      effort_reported: false,
      effort_source: r.effort_source,
      effort_requested: r.effort,
      label: reviewerLabel(spec.name, r.model, r.effort),
      status: "pending",
      verdict: null,
      summary: null,
      error: null,
      started_at: null,
      finished_at: null,
    };
  }

  /** Resolves when every round running in this process has finished. */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running.values()]);
  }

  /** Resolves when this process's round for the review has fully finished (reviewers exited). */
  async settled(id: string): Promise<void> {
    await this.running.get(id);
  }

  async waitFor(id: string, seconds: number): Promise<void> {
    const job = this.running.get(id);
    if (!job) {
      // Running in another process: poll the stored state.
      const until = Date.now() + seconds * 1000;
      // Stops early when only pull reviewers are left: a person may answer tomorrow.
      while (Date.now() < until && isActive(this.get(id).state) && !onlyPullLeft(this.get(id))) await new Promise((r) => setTimeout(r, 500));
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([job, new Promise<void>((r) => (timer = setTimeout(r, seconds * 1000)))]);
    clearTimeout(timer);
  }

  /** Loads a review. A round left in_review with no job in this process was cut off by a restart. */
  get(id: string): Review {
    const loaded = this.store.load(id);
    // Every reviewer answered but the process finishing the round is gone (or never started):
    // finish it here, so saved answers are not lost.
    const rd = loaded.rounds.at(-1);
    if (loaded.state === "in_review" && rd && !this.running.has(id) && roundSettled(rd) && !rd.finished_at && !this.runningElsewhere(rd.finalizing)) {
      if (this.claimFinalize(id, rd.n)) {
        this.finalizeInBackground(id, rd.n);
        return this.store.load(id);
      }
    }
    const review = this.store.load(id);
    this.pruneSources(review);
    const cutOff = (r: Review) => {
      if (this.running.has(id)) return false;
      // Page capture has no reviewer timeout to bound it: only the process itself counts.
      if (r.state === "submitted") return !this.runningElsewhere(r.preparing, false);
      if (r.state !== "in_review") return false;
      const rd = r.rounds.at(-1);
      if (!rd) return true;
      // Every reviewer answered: never failed for a dead process; the round is finished instead.
      if (roundSettled(rd) && !rd.finished_at) return false;
      return !this.runningElsewhere(rd.runner) && !this.runningElsewhere(rd.finalizing) && !waitingOnPull(rd);
    };
    if (!cutOff(review)) return this.expirePull(review);
    let preparing = false;
    const failed = this.store.update(id, (r) => {
      if (!cutOff(r)) return; // changed meanwhile
      preparing = r.state === "submitted";
      r.state = "failed";
      r.preparing = null;
      r.history.push({ at: now(), event: "failed", detail: preparing ? "the snapshot was being taken when the server stopped" : "round was running when the server stopped" });
    });
    // The process taking the first snapshot is gone: its text and half-made snapshot are not kept.
    if (preparing) this.dropUnusedSources(id);
    return failed;
  }

  /**
   * True when another live server process (another agent session, or the rb CLI) is running the
   * latest round. A round older than the longest reviewer timeout plus 10 minutes counts as dead,
   * in case the process id was reused.
   */
  private runningElsewhere(runner: { pid: number; host: string; started_at: string } | null | undefined, ageLimit = true): boolean {
    if (!runner || runner.pid === process.pid) return false;
    if (runner.host !== os.hostname()) return true; // shared storage on another machine: cannot check
    if (!ageLimit) return processAlive(runner.pid);
    const maxTimeout = Math.max(600, ...Object.values(this.config.adapters).filter((a) => a.type !== "pull").map((a) => a.timeout_seconds));
    if (Date.now() - Date.parse(runner.started_at) > (maxTimeout + 600) * 1000) return false;
    try {
      process.kill(runner.pid, 0); // signal 0 only checks that the process exists
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  /** Saves one reviewer's live status so review_status can show progress. Sync, so no interleaving. */
  private saveRun(id: string, n: number, run: ReviewerRun): void {
    this.store.update(id, (r) => {
      const rd = r.rounds.find((x) => x.n === n);
      if (rd) rd.reviewers = rd.reviewers.map((x) => (x.name === run.name ? { ...run } : x));
    });
  }

  private async runRound(id: string, n: number, signal: AbortSignal): Promise<void> {
    const review = this.store.load(id);
    const round = review.rounds.find((r) => r.n === n)!;
    const reviewDir = this.store.dir(id);
    const roundDir = this.store.roundDir(id, n);
    // One read of the config and one rubric for both the prompt and the approval check at dispatch:
    // the rubric folders may change while a slow snapshot runs, and the two must not disagree.
    const current = this.configOrError();
    const paths = current instanceof Error ? this.config : current;
    const rubric = loadRubric(review.request.rubric, paths.rubric_paths, paths.rubric_packs);
    const snap = round.snapshot;
    // This read may have found another file than the snapshot's check did: the one used is checked, and recorded.
    let hiddenRubric = "";
    if (!(current instanceof Error) && current.hidden_paths.length) {
      await refuseHiddenAsync([rubric.file], current.hidden_paths).catch((err: Error) => (hiddenRubric = err.message));
      if (snap.rubric_file !== rubric.file) {
        snap.rubric_file = rubric.file;
        this.store.update(id, (r) => {
          const rd = r.rounds.find((x) => x.n === n);
          if (rd) rd.snapshot.rubric_file = rubric.file;
        });
      }
    }
    const text = snap.markdown_file ? readFileSync(path.join(reviewDir, snap.markdown_file), "utf8") : null;
    const images = screenshotFiles(snap).map((f) => path.join(reviewDir, f));
    const previous = review.rounds.find((r) => r.n === n - 1) ?? null;
    const related = (snap.related ?? []).map((r) => ({ name: path.basename(r.source_path), text: readFileSync(path.join(reviewDir, r.markdown_file), "utf8") }));
    // Older rounds' decisions and those carried from a followed review stay decided (v0.4).
    const history = historyFor(review.rounds, n, review.request.inherited ?? [], review.request.inherited_left_out ?? 0);
    const prompt = hiddenRubric || buildPrompt(review.request, rubric, snap, text, snap.markdown_file ? path.basename(snap.markdown_file) : "", previous, related, history);
    writeFileSync(path.join(roundDir, "prompt.md"), prompt);

    // A cancel can come from another process (rb cancel, another session): watch the stored state.
    const watcher = setInterval(() => {
      try {
        if (this.store.load(id).state === "canceled") this.aborts.get(id)?.abort();
      } catch {
        /* mid-write; try again next tick */
      }
    }, 1000);
    try {
      await this.finishRound(id, n, review, round, prompt, images, roundDir, signal, current, rubric.meta, earlierSections(previous, history), hiddenRubric);
    } finally {
      clearInterval(watcher);
    }
  }

  /** Which reviewers may get this review's work under one read of the config, and how they run. */
  private dispatchRules(
    review: Review,
    rubricMeta: Record<string, unknown>,
    current: Config | Error,
  ): { dispatchError: (name: string) => string | null; adapterFor: (name: string) => Config["adapters"][string] | undefined } {
    try {
      if (current instanceof Error) throw new Error(`Could not re-read the config, so nothing was sent: ${current.message}`);
      const meta = { ...review.rubric_meta, confidential: review.rubric_meta.confidential === true || rubricMeta.confidential === true };
      const allowed = this.allowedReviewers(review.request.rubric, meta, current);
      const hidden = hiddenSince(review.rounds.at(-1)!.snapshot, current.hidden_paths, this.store.dir(review.id));
      if (hidden) throw new Error(`${hidden}; nothing was sent`);
      return {
        adapterFor: (name) => current.adapters[name],
        dispatchError: (name) => {
          if (!current.adapters[name]) return "no longer configured; nothing was sent";
          if (allowed && !allowed.includes(name)) return `no longer approved for ${review.request.rubric}; nothing was sent`;
          // Decisions carried from a followed review: their rubrics' approvals, from the same read.
          const carried = this.unapprovedFor(carriedSources(review), [name], current);
          return carried ? `${carried}; nothing was sent` : null;
        },
      };
    } catch (err) {
      const message = (err as Error).message;
      return { adapterFor: () => undefined, dispatchError: () => message };
    }
  }

  private async finishRound(
    id: string,
    n: number,
    review: Review,
    round: Round,
    prompt: string,
    images: string[],
    roundDir: string,
    signal: AbortSignal,
    current: Config | Error,
    rubricMeta: Record<string, unknown>,
    earlier = "",
    /** Why nobody may get this round, found while its prompt was made. */
    refusal = "",
  ): Promise<void> {
    // Last check before anything leaves the machine: approvals and reviewer definitions as they
    // are on disk right now, from the same read (a reviewer repointed to another provider runs as
    // configured now, not as configured when this server started), and the rubric the prompt was
    // built from: confidential if it was when submitted or is now.
    const { dispatchError: ruledOut, adapterFor } = this.dispatchRules(review, rubricMeta, current);
    const dispatchError = (name: string) => refusal || ruledOut(name);
    // Pull reviewers are not started: they wait until someone claims the work (review_claim).
    for (const run of round.reviewers.filter((r) => r.adapter === "pull")) {
      const refused = dispatchError(run.name);
      Object.assign(run, refused ? { status: "failed", error: refused, finished_at: now() } : { status: "waiting", deadline: this.pullDeadline(run.name) });
      this.saveRun(id, n, run);
    }
    await Promise.all(
      round.reviewers
        .filter((r) => r.adapter !== "pull")
        .map(async (run) => {
          run.status = "running";
          run.started_at = now();
          this.saveRun(id, n, run);
          try {
            const refused = dispatchError(run.name);
            if (refused) throw new Error(refused);
            const cfg = adapterFor(run.name)!;
            const deadline = Date.now() + cfg.timeout_seconds * 1000;
            const job: ReviewJob = {
              reviewerName: run.name,
              prompt,
              earlier,
              cwd: roundDir,
              outDir: roundDir,
              images,
              git: round.snapshot.git
                ? {
                  tree: path.join(this.store.dir(id), round.snapshot.git.tree_dir),
                  patch: path.join(this.store.dir(id), round.snapshot.git.patch_file),
                  gitlinks: round.snapshot.git.gitlinks,
                }
                : undefined,
              model: run.model_requested,
              effort: run.effort_requested,
              signal,
            };
            let res = await runAdapter(cfg, job);
            if (asksWithoutFindings(res.output)) res = await this.askAgain(review, run, rubricMeta, job, res.output, deadline);
            writeFileSync(path.join(roundDir, `${run.name}.json`), JSON.stringify(res.output, null, 2));
            // Record what actually ran when the CLI reports it (SPEC 8a).
            if (res.reportedModel) Object.assign(run, { model: res.reportedModel, model_reported: true });
            if (res.reportedEffort) Object.assign(run, { effort: res.reportedEffort, effort_reported: true });
            run.label = reviewerLabel(run.name, run.model, run.effort);
            run.status = "done";
            run.verdict = res.output.verdict;
            run.summary = res.output.summary;
          } catch (err) {
            run.status = "failed";
            run.error = signal.aborted ? "canceled" : err instanceof Error ? err.message : String(err);
          } finally {
            run.finished_at = now();
            this.saveRun(id, n, run);
          }
        }),
    );
    if (this.claimFinalize(id, n)) await this.finalize(id, n, signal);
  }

  /**
   * A reviewer asked for changes but named none (seen once: a valid answer whose summary was random
   * words). It is asked once more, within its own time limit, so the round never runs longer than
   * other processes allow for it; what it may be sent is checked again first. Throws, so the reviewer
   * counts as failed, if that gives no usable answer either.
   */
  private async askAgain(review: Review, run: ReviewerRun, rubricMeta: Record<string, unknown>, job: ReviewJob, first: ReviewerOutput, deadline: number): Promise<AdapterResult> {
    const name = job.reviewerName;
    const problem = "asked for changes without naming any";
    writeFileSync(path.join(internalDir(job.outDir), `${name}.unusable.json`), JSON.stringify(first, null, 2));
    // Another process may have canceled the review: the saved state says so before the signal does.
    let open = false;
    this.store.update(review.id, (r) => {
      open = r.state === "in_review" && r.rounds.at(-1)?.n === review.rounds.at(-1)?.n;
      if (open) r.history.push({ at: now(), event: "unusable_answer", detail: `${name} ${problem}` });
    });
    // Saving can wait for the lock, so what follows is read after it: nothing may come between these
    // checks and sending the work again.
    if (!open || job.signal?.aborted) throw new Error("canceled");
    const current = this.configOrError();
    const meta = current instanceof Error ? {} : this.metaNow(review, current);
    // The prompt is the same one: confidential if the rubric it was built from was, whatever is saved now.
    const { dispatchError, adapterFor } = this.dispatchRules(review, { ...meta, confidential: meta.confidential === true || rubricMeta.confidential === true }, current);
    const refused = dispatchError(name);
    if (refused) throw new Error(`${problem}, and was not asked again: ${refused.replaceAll(/[;,]( so)? nothing was sent/g, "")}`);
    const cfg = adapterFor(name)!;
    // The run is recorded under the vendor it was planned with, and the merge gate counts it as that one.
    if (cfg.type !== run.adapter || cfg.vendor !== run.vendor) throw new Error(`${problem}, and was not asked again: its type or vendor changed in the config meanwhile`);
    const left = Math.floor((deadline - Date.now()) / 1000);
    if (left < 5) throw new Error(`${problem}, and its time (timeout_seconds) was used up, so it was not asked again`);
    let second: AdapterResult;
    try {
      second = await runAdapter({ ...cfg, timeout_seconds: Math.min(left, cfg.timeout_seconds) }, job);
    } catch (err) {
      throw new Error(`${problem}; asked once more, it failed: ${(err as Error).message}`);
    }
    if (asksWithoutFindings(second.output)) throw new Error(`${problem}, also when asked once more`);
    return second;
  }

  /** When a pull reviewer must answer by. */
  private pullDeadline(name: string): string {
    const seconds = this.config.adapters[name]?.timeout_seconds ?? 86400;
    return new Date(Date.now() + seconds * 1000).toISOString();
  }

  /**
   * True when every reviewer of round n has finished and this process may finish the round: it
   * records itself as the finisher under the lock, so only one process merges and decides.
   */
  private claimFinalize(id: string, n: number): boolean {
    let mine = false;
    this.store.update(id, (r) => {
      const rd = r.rounds.find((x) => x.n === n);
      if (!rd || rd.finished_at || !roundSettled(rd)) return;
      if (rd.finalizing && rd.finalizing.pid !== process.pid && this.runningElsewhere(rd.finalizing)) return;
      rd.finalizing = { pid: process.pid, host: os.hostname(), started_at: now() };
      mine = true;
    });
    return mine;
  }

  /** Merges the finished reviewers' findings, applies the policy and sets the review state. */
  private async finalize(id: string, n: number, signal: AbortSignal): Promise<void> {
    const roundDir = this.store.roundDir(id, n);
    // An unusable answer saved by a version before 0.7.1, in a round that waited for a pull reviewer.
    const review = this.store.update(id, (r) => {
      failUnusable(r.rounds.find((x) => x.n === n)!, roundDir);
    });
    const round = review.rounds.find((r) => r.n === n)!;
    const outputs = round.reviewers
      .filter((run) => run.status === "done")
      .map((run) => ({ run, output: ReviewerOutput.parse(JSON.parse(readFileSync(path.join(roundDir, `${run.name}.json`), "utf8"))) }));
    // Merge the same finding from several reviewers before the policy decides what blocks.
    // This awaits a model, so it happens before the final reload below (a cancel may land meanwhile).
    const raised = outputs.flatMap(({ run, output }) => output.findings.map((finding) => ({ finding, reviewer: run.label })));
    const policy: PolicyOptions = {
      stage: review.request.stage,
      max_blocking: (round.policy ?? this.config.policy).max_blocking,
      high_blocks_always: review.rubric_meta.high_blocks_always === true,
      later_round: n >= 2 && laterRounds(round) === "stricter",
    };
    // The merge model sees quotes: approvals as the rubric is now (confidential if it became so).
    const { merged, merge } = await this.merge(raised, review.request.rubric, review.rubric_meta, roundDir, signal, (f) => wouldBlock(f, policy), review, round.snapshot);
    const findings: Finding[] = merged.map((m, i) => ({
      ...m.finding,
      finding_id: `r${n}.f${i + 1}`,
      reviewer: m.reviewer,
      round: n,
      blocking: false,
      severity: severityOf(m.finding),
      agreement: m.agreement,
      also_raised_by: m.also_raised_by,
      response: null,
    }));
    // v0.4: a finding that repeats an earlier decision shown in this round's prompt blocks less.
    // Reviewers mark repeats; a model checks the blocking candidates they did not mark.
    const history = historyFor(review.rounds, n, review.request.inherited ?? [], review.request.inherited_left_out ?? 0);
    const targets = repeatTargets(review.rounds, n, history, review.request.inherited ?? []);
    // Shown but not settled (accepted, or never answered): the ordinary rule, no note. Never shown: a note.
    const shown = new Set([...(review.rounds.find((r) => r.n === n - 1)?.findings ?? []).map((f) => f.finding_id), ...history.items.map((d) => d.ref)]);
    const badRefs: string[] = [];
    for (const f of findings) {
      if (!f.repeats) continue;
      const d = targets.get(f.repeats);
      if (d) f.repeat = { of: d.ref, by: "reviewer", status: d.status, reason: d.reason };
      else if (!shown.has(f.repeats)) badRefs.push(`${f.finding_id} (${f.repeats})`);
    }
    const asPolicy = (f: Finding) => ({ ...f, is_repeat: Boolean(f.repeat) });
    // Only findings no reviewer marked go to the model: a mark it cannot overrule (a disagreement
    // between reviewers, or an id that was not shown) keeps the ordinary rule.
    const candidates = findings.filter((f, i) => merged[i].unmarked && wouldBlock(asPolicy(f), policy));
    const shownAll = shownDecisions(review.rounds, n, history);
    const repeatCheck = targets.size && candidates.length ? await this.repeatCheck(candidates, targets, shownAll, review, roundDir, signal, round.snapshot) : null;
    for (const [f, d] of repeatCheck?.matches ?? []) f.repeat = { of: d.ref, by: "model", status: d.status, reason: d.reason };
    const blocking = computeBlocking(findings.map(asPolicy), policy);
    findings.forEach((f, i) => {
      f.blocking = blocking[i];
      // Would block on its own, but the round's limit kept only the riskiest: say so, so it is not
      // read as a minor point.
      if (!f.blocking && wouldBlock(asPolicy(f), policy)) f.over_limit = true;
    });

    // Apply the results to the latest stored state, under the lock.
    this.store.update(id, (fresh) => {
      const freshRound = fresh.rounds.find((r) => r.n === n);
      if (!freshRound || freshRound.finished_at) return;
      freshRound.findings = findings;
      freshRound.merge = merge;
      if (repeatCheck) freshRound.repeat_check = repeatCheck.record;
      freshRound.finished_at = now();
      freshRound.finalizing = null;
      // Canceled meanwhile, or a newer round started (after a restart marked this one failed):
      // keep this round's results but leave the review state alone.
      if (fresh.state !== "in_review" || fresh.rounds.at(-1)!.n !== n) return;
      fresh.state = this.stateAfterRound(fresh, freshRound);
      if (badRefs.length) {
        fresh.notes.push(`Round ${n}: ${badRefs.join(", ")} named as repeated an earlier finding the reviewers were not shown; the ordinary rule applied.`);
      }
      if (repeatCheck?.record.error) fresh.notes.push(`Round ${n}: the repeat check did not run (${repeatCheck.record.error}); the ordinary rule applied.`);
      const failed = freshRound.reviewers.filter((r) => r.status === "failed").map((r) => r.label);
      if (failed.length && fresh.state !== "failed") {
        fresh.notes.push(`Round ${n}: reviewer(s) ${failed.join(", ")} failed; their review is missing from this round.`);
      }
      fresh.history.push({
        at: now(),
        event: "round_finished",
        detail: `round ${n}: ${findings.filter((f) => f.blocking).length} blocking, ${findings.filter((f) => !f.blocking).length} advisory${failed.length ? `, failed: ${failed.join(", ")}` : ""}, state ${fresh.state}`,
      });
    });
  }

  /** Runs finalize in the background, tracked like a round so waiters see it. */
  private finalizeInBackground(id: string, n: number): void {
    if (this.running.has(id)) return;
    const abort = new AbortController();
    this.aborts.set(id, abort);
    // A cancel from another process (rb cancel) stops a slow merge model too.
    const watcher = setInterval(() => {
      try {
        if (this.store.load(id).state === "canceled") abort.abort();
      } catch {
        /* mid-write; next tick */
      }
    }, 1000);
    const job = this.finalize(id, n, abort.signal)
      .catch((err) => this.recordRoundError(id, n, err, abort))
      .finally(() => {
        clearInterval(watcher);
        this.running.delete(id);
        this.aborts.delete(id);
      });
    this.running.set(id, job);
  }

  // ---- Pull reviewers (SPEC 8b): people or agents that fetch the work and post their answer. ----

  /** Pull reviewer work waiting for an answer, oldest first. */
  pending(reviewer?: string): PendingWork[] {
    return pendingFrom(this.list("in_review", 1000), reviewer);
  }

  /**
   * Every saved review, newest first, read asynchronously and without side effects (no cut-off
   * checks): for listings such as the inbox, which must not hold up the server on a large archive.
   */
  async summaries(): Promise<Review[]> {
    if (!existsSync(this.store.root)) return [];
    const dirs = (await readdir(this.store.root)).filter((d) => /^rv_[0-9a-z]{26}$/.test(d)).sort().reverse();
    const out: Review[] = [];
    for (const d of dirs) {
      try {
        let r: Review = JSON.parse(await readFile(path.join(this.store.root, d, "review.json"), "utf8"));
        // A pull reviewer past its deadline, or a round whose answers are all in but which nobody is
        // finishing: settle it now (get does both), so a listing never shows a stale state.
        const rd = r.rounds.at(-1);
        const overdue = r.state === "in_review" && (rd?.reviewers ?? []).some((x) => x.adapter === "pull" && (x.status === "waiting" || x.status === "running") && x.deadline && Date.parse(x.deadline) < Date.now());
        const unfinished = r.state === "in_review" && rd && !rd.finished_at && roundSettled(rd);
        if (overdue || unfinished) r = this.get(r.id);
        out.push(r);
      } catch {
        /* no review.json yet, or mid-write */
      }
    }
    return out;
  }



  /**
   * Claims a pull reviewer's work: returns the reviewer prompt, the files and the answer schema,
   * plus a token for review_post. Approvals are checked against the config on disk now, and a
   * reviewer with claim_clients only accepts those MCP clients.
   */
  claim(id: string, reviewer: string, who: { by: string; client: string | null }): ClaimedWork {
    if (!who.by.trim()) throw new Error("Claiming needs a name in by (the person or agent doing the review).");
    const current = this.currentConfig();
    const adapter = current.adapters[reviewer];
    if (!adapter || adapter.type !== "pull") throw new Error(`"${reviewer}" is not a pull reviewer in the config.`);
    if (adapter.claim_clients.length && !adapter.claim_clients.includes(who.client ?? "")) {
      throw new Error(`Reviewer "${reviewer}" accepts claims only from ${adapter.claim_clients.join(", ")} (this client: ${who.client ?? "unknown"}).`);
    }
    // Everything the claimant needs is read before the claim is saved: a claim whose payload could
    // not be built (a rubric renamed meanwhile) would lock the work until someone releases it.
    const before = this.get(id);
    if (before.state !== "in_review") throw new Error(`Review ${id} is ${before.state}; there is nothing to claim.`);
    const hidden = hiddenSince(before.rounds.at(-1)!.snapshot, current.hidden_paths, this.store.dir(id));
    if (hidden) throw new Error(`${hidden}. Nothing was sent.`);
    const expected = before.rounds.at(-1)!.n;
    const prompt = readFileSync(path.join(this.store.roundDir(id, expected), "prompt.md"), "utf8");
    const rubricNow = loadRubric(before.request.rubric, current.rubric_paths, current.rubric_packs);
    refuseHiddenFiles([rubricNow.file], current.hidden_paths); // it may be another file by now
    const rubricText = rubricNow.body;
    // Versions before 0.8.0 did not record which rubric file is in the prompt: it is known only if it is today's.
    if (current.hidden_paths.length && !before.rounds.at(-1)!.snapshot.rubric_file && !prompt.includes(rubricPart(rubricNow))) {
      throw new Error("This review was prepared by an older review-bus with another rubric text than today's, and hidden_paths in the config may cover where that came from. Nothing was sent. Cancel the review and submit the work again.");
    }
    const token = randomBytes(16).toString("hex");
    let n = 0;
    let claimedAt = "";
    // Unique per claim, unlike a timestamp: two claims in the same millisecond stay apart.
    const claimId = randomBytes(6).toString("hex");
    const review = this.store.update(id, (r) => {
      if (r.state !== "in_review") throw new Error(`Review ${id} is ${r.state}; there is nothing to claim.`);
      const round = r.rounds.at(-1)!;
      if (round.n !== expected) throw new Error(`Review ${id} moved on to round ${round.n} meanwhile; claim again.`);
      const run = round.reviewers.find((x) => x.name === reviewer);
      if (!run || run.adapter !== "pull") throw new Error(`Review ${id} round ${round.n} has no pull reviewer "${reviewer}".`);
      if (run.status !== "waiting") throw new Error(`Reviewer "${reviewer}" of review ${id} is ${run.status === "running" ? `already claimed by ${run.claim?.by}` : run.status}.`);
      if (run.deadline && Date.parse(run.deadline) < Date.now()) throw new Error(`Reviewer "${reviewer}" of review ${id} is past its deadline (${run.deadline}).`);
      // Confidential if it was when submitted or is now (a rubric marked confidential later).
      const allowed = this.allowedReviewers(r.request.rubric, { ...r.rubric_meta, confidential: r.rubric_meta.confidential === true || rubricNow.meta.confidential === true }, current);
      if (allowed && !allowed.includes(reviewer)) throw new Error(`Reviewer "${reviewer}" is no longer approved for ${r.request.rubric}. Nothing was sent.`);
      const carriedBlock = this.unapprovedFor(carriedSources(r), [reviewer]);
      if (carriedBlock) throw new Error(`${carriedBlock}. Nothing was sent.`);
      run.status = "running";
      run.started_at = now();
      claimedAt = now();
      run.claim = { id: claimId, by: who.by.trim(), client: who.client, at: claimedAt, token_sha256: sha256(token) };
      r.history.push({ at: now(), event: "claimed", detail: `${reviewer} by ${who.by.trim()}${who.client ? ` (${who.client})` : ""}` });
      n = round.n;
    });
    const round = review.rounds.find((x) => x.n === n)!;
    const dir = this.store.dir(id);
    const files = [
      round.snapshot.markdown_file,
      round.snapshot.git?.tree_dir,
      ...screenshotFiles(round.snapshot),
      ...(round.snapshot.related ?? []).map((x) => x.markdown_file),
    ].filter((f): f is string => Boolean(f));
    return {
      review_id: id,
      round: n,
      reviewer,
      token,
      claimed_at: claimedAt,
      claim_id: claimId,
      deadline: round.reviewers.find((x) => x.name === reviewer)!.deadline ?? null,
      round_dir: this.store.roundDir(id, n),
      files: files.map((f) => path.join(dir, f)),
      snapshot_files: [
        round.snapshot.markdown_file,
        round.snapshot.git?.patch_file,
        ...screenshotFiles(round.snapshot),
        ...(round.snapshot.related ?? []).map((x) => x.markdown_file),
      ].filter((f): f is string => Boolean(f)),
      prompt,
      output_schema: reviewerOutputJsonSchema(),
      rubric: review.request.rubric,
      rubric_text: rubricText,
      patch_file: round.snapshot.git?.patch_file ?? null,
      intent: review.request.intent,
      assumptions: review.request.assumptions,
      criteria: review.request.criteria,
    };
  }

  /**
   * A pull reviewer's answer: reviewer output JSON (the same shape headless reviewers return), or a
   * decline with a reason. The last answer of a round finishes it (merge, policy, state).
   */
  async post(
    id: string,
    reviewer: string,
    token: string,
    answer: { output?: unknown; decline?: string; model?: string | null },
    /** How long to wait for the round to finish after saving the last answer (merge model). The answer is saved either way. */
    opts: { waitSeconds?: number } = {},
  ): Promise<Review> {
    let output: ReviewerOutput | null = null;
    if (!answer.decline) {
      const parsed = ReviewerOutput.safeParse(answer.output);
      if (!parsed.success) {
        throw new Error(`The answer does not match the reviewer output schema: ${parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
      }
      output = parsed.data;
    }
    this.get(id); // records a missed deadline first, so a late answer is refused below
    let n = 0;
    let finish = false;
    // Waits for the lock without blocking the server (rb serve answers other requests meanwhile).
    await this.store.updateAsync(id, (r) => {
      if (r.state !== "in_review") throw new Error(`Review ${id} is ${r.state}; the answer was not recorded.`);
      const round = r.rounds.at(-1)!;
      const run = round.reviewers.find((x) => x.name === reviewer);
      if (!run || run.adapter !== "pull") throw new Error(`Review ${id} round ${round.n} has no pull reviewer "${reviewer}".`);
      if (run.status === "failed" && run.error?.startsWith("no answer by the deadline")) throw new Error(`Reviewer "${reviewer}" missed its deadline (${run.deadline}); the answer was not recorded.`);
      if (run.deadline && Date.parse(run.deadline) < Date.now()) throw new Error(`Reviewer "${reviewer}" missed its deadline (${run.deadline}); the answer was not recorded.`);
      if (run.status !== "running" || !run.claim || !safeEqual(run.claim.token_sha256, sha256(token))) {
        throw new Error(`No claim of "${reviewer}" on review ${id} round ${round.n} matches this token. Claim it first (review_claim).`);
      }
      // After the claim is checked: the message says that it still stands.
      if (output && asksWithoutFindings(output)) throw new UnnamedChanges();
      n = round.n;
      const t = now();
      if (output) {
        writeFileSync(path.join(this.store.roundDir(id, n), `${reviewer}.json`), JSON.stringify(output, null, 2));
        const model = answer.model?.trim() || null;
        Object.assign(run, {
          status: "done",
          verdict: output.verdict,
          summary: output.summary,
          ...(model ? { model, model_reported: true } : {}),
        });
        run.label = reviewerLabel(run.name, run.model, run.effort);
      } else {
        Object.assign(run, { status: "failed", error: `declined by ${run.claim.by}: ${answer.decline}` });
      }
      run.finished_at = t;
      r.history.push({ at: t, event: output ? "posted" : "declined", detail: `${reviewer} by ${run.claim.by}` });
      if (roundSettled(round) && !round.finished_at) {
        round.finalizing = { pid: process.pid, host: os.hostname(), started_at: t };
        finish = true;
      }
    });
    if (finish) {
      // Tracked like a round, so this process does not mistake its own finishing for a cut-off round.
      this.finalizeInBackground(id, n);
      const job = this.running.get(id);
      const seconds = opts.waitSeconds ?? Infinity;
      if (job && Number.isFinite(seconds)) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([job, new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, seconds) * 1000)))]);
        clearTimeout(timer);
      } else await job;
    }
    return this.get(id);
  }

  /**
   * The rubric settings that decide where work may go: as saved with the review, but confidential
   * if the rubric is confidential now. A rubric that cannot be loaded now (renamed, broken) counts as
   * confidential: when in doubt, nothing goes to a reviewer or model without an approval.
   */
  private metaNow(review: Review, current: Config): Record<string, unknown> {
    try {
      // Rubric folders and packs as configured now: a confidential replacement added while a server
      // runs counts at once.
      const now = loadRubric(review.request.rubric, current.rubric_paths, current.rubric_packs).meta;
      return { ...review.rubric_meta, confidential: review.rubric_meta.confidential === true || now.confidential === true };
    } catch {
      return { ...review.rubric_meta, confidential: true };
    }
  }

  /**
   * A file of a review that review-bus wrote and recorded in a round's snapshot (the Markdown, the
   * patch, related documents, screenshots), as a regular file reached without a symlink. Never the
   * project copy or review.json. Null when it is not one.
   */
  snapshotFile(id: string, rel: string, round?: number): { file: string; image: boolean } | null {
    const review = this.get(id);
    const recorded = new Set(
      review.rounds.filter((rd) => round === undefined || rd.n === round).flatMap((rd) => [
        rd.snapshot.markdown_file,
        rd.snapshot.git?.patch_file,
        ...(rd.snapshot.related ?? []).map((x) => x.markdown_file),
        ...(rd.snapshot.pages ?? []).flatMap((p) => p.screenshots.map((s) => s.file)),
      ]),
    );
    if (!recorded.has(rel)) return null;
    const file = path.join(this.store.dir(id), rel);
    try {
      if (!lstatSync(file).isFile() || realpathSync(file) !== path.join(realpathSync(this.store.dir(id)), rel)) return null;
    } catch {
      return null;
    }
    return { file, image: rel.endsWith(".png") };
  }

  /** A snapshot file for the web inbox; throws when hidden_paths covers the round it is of by now. */
  inboxFile(id: string, rel: string): { file: string; image: boolean } | null {
    const found = this.snapshotFile(id, rel);
    const round = this.get(id).rounds.find((r) => rel.startsWith(`r${r.n}/`));
    if (!found || !round) return null;
    const hidden = hiddenSince(round.snapshot, this.currentConfig().hidden_paths, this.store.dir(id));
    if (hidden) throw new Error(`${hidden}. The file is not shown.`);
    return found;
  }

  /** A snapshot file for whoever holds a live claim on the review (pull reviewers on another machine). */
  claimedFile(id: string, reviewer: string, token: string, rel: string): { file: string; image: boolean } {
    const review = this.get(id);
    const run = review.rounds.at(-1)?.reviewers.find((x) => x.name === reviewer);
    if (review.state !== "in_review" || !run || run.status !== "running" || !run.claim || !safeEqual(run.claim.token_sha256, sha256(token))) {
      throw new Error(`No live claim of "${reviewer}" on review ${id} matches this token.`);
    }
    // Approval is checked again for every file: the rubric may have become confidential since the claim.
    const current = this.currentConfig();
    const allowed = this.allowedReviewers(review.request.rubric, this.metaNow(review, current), current);
    if (allowed && !allowed.includes(reviewer)) throw new Error(`Reviewer "${reviewer}" is no longer approved for ${review.request.rubric}. Nothing was sent.`);
    const hidden = hiddenSince(review.rounds.at(-1)!.snapshot, current.hidden_paths, this.store.dir(review.id));
    if (hidden) throw new Error(`${hidden}. Nothing was sent.`);
    // Only the claimed round's files: an earlier round may hold a version the author replaced.
    const found = this.snapshotFile(id, rel, review.rounds.at(-1)!.n);
    if (!found) throw new Error(`${rel} is not a file of this round's snapshot. Use the paths review_claim lists (relative to the review folder).`);
    return found;
  }

  /** Gives up a claim (an abandoned browser tab, the wrong person): the work waits for a new claim. */
  /**
   * claimId names the claim being given up (claim_id, from the claim or from pending): a release
   * repeated after someone else claimed the work again must not drop the newer claim.
   */
  release(id: string, reviewer: string, by: string, claimId: string): Review {
    if (!claimId) throw new Error("Releasing needs claim_id: the id of the claim you are giving up (review_claim and review_pending show it).");
    this.get(id);
    return this.store.update(id, (r) => {
      if (r.state !== "in_review") throw new Error(`Review ${id} is ${r.state}; there is no claim to release.`);
      const run = r.rounds.at(-1)!.reviewers.find((x) => x.name === reviewer);
      if (!run || run.adapter !== "pull" || run.status !== "running" || !run.claim) throw new Error(`Reviewer "${reviewer}" of review ${id} is not claimed.`);
      // A release from an old page must not drop a newer claim.
      if (run.claim.id !== claimId) throw new Error(`Reviewer "${reviewer}" was claimed again since (by ${run.claim.by}); nothing was released.`);
      r.history.push({ at: now(), event: "released", detail: `${reviewer}, claimed by ${run.claim.by}, released by ${by.trim() || "someone"}` });
      Object.assign(run, { status: "waiting", claim: null, started_at: null });
    });
  }

  /** Marks pull reviewers that missed their deadline as failed; finishes the round if that was the last one. */
  private expirePull(review: Review): Review {
    const round = review.rounds.at(-1);
    const late = (r: Review) =>
      r.state === "in_review" &&
      (r.rounds.at(-1)?.reviewers ?? []).some((x) => x.adapter === "pull" && (x.status === "waiting" || x.status === "running") && x.deadline && Date.parse(x.deadline) < Date.now());
    if (!round || !late(review)) return review;
    let finish = false;
    const updated = this.store.update(review.id, (r) => {
      if (!late(r)) return;
      const rd = r.rounds.at(-1)!;
      for (const x of rd.reviewers) {
        if (x.adapter === "pull" && (x.status === "waiting" || x.status === "running") && x.deadline && Date.parse(x.deadline) < Date.now()) {
          Object.assign(x, { status: "failed", error: `no answer by the deadline (${x.deadline})`, finished_at: now() });
        }
      }
      if (roundSettled(rd) && !rd.finished_at && !(rd.finalizing && this.runningElsewhere(rd.finalizing))) {
        rd.finalizing = { pid: process.pid, host: os.hostname(), started_at: now() };
        finish = true;
      }
    });
    if (finish) this.finalizeInBackground(review.id, round.n);
    return updated;
  }

  private recordRoundError(id: string, n: number, err: unknown, abort: AbortController): void {
    abort.abort();
    const message = err instanceof Error ? err.message : String(err);
    try {
      this.store.update(id, (r) => {
        const round = r.rounds.find((x) => x.n === n);
        if (round && !round.finished_at) round.finished_at = now();
        // Leave a canceled review, or a newer round, alone.
        if (r.state !== "in_review" || r.rounds.at(-1)?.n !== n) return;
        r.state = "failed";
        r.history.push({ at: now(), event: "failed", detail: `round ${n}: ${message}` });
      });
    } catch (e) {
      console.error(`review-bus: round ${n} of ${id} failed (${message}) and could not be recorded: ${(e as Error).message}`);
    }
  }

  /**
   * v0.4: one call to the merge model (merge_with) finds blocking candidates that repeat an earlier
   * decision shown in the prompt, which the reviewers did not mark. Without a usable model, or if the
   * call fails, nothing is matched and the record says why.
   */
  private async repeatCheck(
    candidates: Finding[],
    targets: Map<string, Decision>,
    shown: Decision[],
    review: Review,
    roundDir: string,
    signal: AbortSignal,
    snapshot: Snapshot,
  ): Promise<{ matches: [Finding, Decision][]; record: NonNullable<Round["repeat_check"]> }> {
    const none = (error: string | null, by: string | null = null) => ({ matches: [] as [Finding, Decision][], record: { by, found: 0, error } });
    let current: Config;
    let allowed: string[] | null;
    try {
      current = this.currentConfig();
      allowed = this.allowedReviewers(review.request.rubric, this.metaNow(review, current), current);
      const hidden = hiddenSince(snapshot, current.hidden_paths, this.store.dir(review.id));
      if (hidden) throw new Error(hidden);
    } catch (err) {
      return none((err as Error).message);
    }
    const mw = current.merge_with;
    if (!mw || !current.adapters[mw.adapter]) return none("no merge_with model is configured");
    if (allowed && !allowed.includes(mw.adapter)) return none(`${mw.adapter} is not approved for ${review.request.rubric}`);
    // The model sees carried decisions too: it must be approved for the rubrics they come from.
    // Shown decisions, and every carried one: a finding may quote a decision the budget no longer shows.
    const blocked = this.unapprovedFor([...shown, ...carriedSources(review)], [mw.adapter], current);
    if (blocked) return none(blocked);
    const label = reviewerLabel(mw.adapter, mw.model, mw.effort);
    const decisions = shown;
    try {
      const res = await runStructured(current.adapters[mw.adapter], {
        reviewerName: "repeats",
        prompt: repeatPrompt(candidates, decisions),
        cwd: roundDir,
        outDir: internalDir(roundDir),
        model: mw.model,
        effort: mw.effort,
        signal,
        schema: REPEAT_SCHEMA as unknown as Record<string, unknown>,
        tools: "none",
      });
      const matches = applyRepeatMatches(candidates, targets, (res.json as { matches?: unknown } | null)?.matches);
      const by = reviewerLabel(mw.adapter, res.reportedModel ?? mw.model, res.reportedEffort ?? mw.effort);
      return { matches, record: { by, found: matches.length, error: null } };
    } catch (err) {
      return none(`the call failed: ${(err as Error).message}`, label);
    }
  }

  /**
   * Merges duplicates across reviewers: with the configured model when there is one (and it may see
   * this rubric's content), else with conservative word-based rules.
   */
  private async merge(
    raised: Raised[],
    rubricName: string,
    rubricMeta: Record<string, unknown>,
    roundDir: string,
    signal: AbortSignal,
    canBlock: CanBlock,
    review?: Review,
    /** Of the round the findings are from: a newer one may have started meanwhile. */
    snapshot?: Snapshot,
  ): Promise<{ merged: Merged[]; merge: NonNullable<Round["merge"]> }> {
    const reviewers = new Set(raised.map((r) => r.reviewer));
    if (reviewers.size < 2) return { merged: mergeFindings(raised, canBlock), merge: { method: "none", by: null, error: null } };
    // The merge model sees quotes from the work: check approvals as they are on disk now.
    let current: Config;
    let allowed: string[] | null;
    try {
      current = this.currentConfig();
      // Confidential as the rubric is now, under the config as it is now (fail closed).
      const meta = review ? this.metaNow(review, current) : rubricMeta;
      // Throws for a confidential rubric whose approval entry was removed: then no model sees it.
      allowed = this.allowedReviewers(rubricName, meta, current);
      // The findings may quote a file that is hidden since the reviewers got it.
      const hidden = review && snapshot ? hiddenSince(snapshot, current.hidden_paths, this.store.dir(review.id)) : null;
      if (hidden) throw new Error(hidden);
    } catch (err) {
      return { merged: mergeFindings(raised, canBlock), merge: { method: "rules", by: null, error: (err as Error).message } };
    }
    const mw = current.merge_with;
    if (!mw || !current.adapters[mw.adapter] || (allowed && !allowed.includes(mw.adapter))) {
      return { merged: mergeFindings(raised, canBlock), merge: { method: "rules", by: null, error: mw ? `${mw.adapter} is not approved for ${rubricName}` : null } };
    }
    // Findings may quote carried decisions: the merge model must be approved for their rubrics too.
    const carriedBlock = review ? this.unapprovedFor(carriedSources(review), [mw.adapter]) : null;
    if (carriedBlock) return { merged: mergeFindings(raised, canBlock), merge: { method: "rules", by: null, error: carriedBlock } };
    const label = reviewerLabel(mw.adapter, mw.model, mw.effort);
    try {
      const res = await runStructured(current.adapters[mw.adapter], {
        reviewerName: "merge",
        prompt: mergePrompt(raised),
        cwd: roundDir,
        outDir: internalDir(roundDir),
        model: mw.model,
        effort: mw.effort,
        signal,
        schema: MERGE_SCHEMA as unknown as Record<string, unknown>,
        tools: "none",
      });
      const merged = applyGroups(raised, (res.json as { groups?: unknown } | null)?.groups, canBlock);
      if (!merged) throw new Error("the grouping put a finding in two groups");
      return { merged, merge: { method: "model", by: reviewerLabel(mw.adapter, res.reportedModel ?? mw.model, res.reportedEffort ?? mw.effort), error: null } };
    } catch (err) {
      return { merged: mergeFindings(raised, canBlock), merge: { method: "rules", by: label, error: `model merge failed, used rules: ${(err as Error).message}` } };
    }
  }

  private stateAfterRound(review: Review, round: Round): ReviewState {
    if (round.reviewers.every((r: ReviewerRun) => r.status === "failed")) return "failed";
    const openBlocking = round.findings.some((f) => f.blocking);
    // A requested reviewer that failed means the review is incomplete: never approve it.
    // With blocking findings from the others the author has work anyway; without, resubmit to retry.
    const someFailed = round.reviewers.some((r: ReviewerRun) => r.status === "failed");
    if (!openBlocking && someFailed) return "failed";
    if (!openBlocking) return review.rubric_meta.require_signoff === true ? "awaiting_signoff" : "approved";
    if (round.n >= (round.policy ?? this.config.policy).max_rounds) return "escalated";
    return "changes_requested";
  }
}
