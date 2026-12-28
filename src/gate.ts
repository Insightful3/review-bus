// The merge gate (TASKS, v0.6 design): says whether a reviewed pull request may merge without a
// person. It never merges and calls no Git host. Two halves: facts, everything about the pull
// request and its reviews that does not depend on the gate's settings, recorded with every answer;
// and decide(), a pure function of facts and policy, so --replay can recompute old answers when the
// policy is tuned. When in doubt, a person.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Config, HiddenRule } from "./config.js";
import { containsCommit, FULL_COMMIT, plainRemote, pullRequestRange, repoIdentity } from "./git.js";
import { changedHidden, rulesHash } from "./hidden.js";
import { clean, LOCKFILE } from "./lockfiles.js";
import type { Review } from "./types.js";

export type GateConfig = Config["gate"];

/** What CI passes: read by CI from the pull request, never from an agent. */
export interface GateRequest {
  review_id: string;
  repo: string;
  pr: string;
  target: string;
  /** The target branch's commit, as CI sees it: the range is computed from this, never from the clone's own refs. */
  target_sha: string;
  head: string;
  /** The vendor of the agent that pushed the head, from the pipeline's own record. */
  author: string;
}

/** Everything decide() needs, independent of the gate's settings. Stored with every answer. */
export interface GateFacts {
  /** Hard stops that no setting can lift, with their reasons. */
  stops: string[];
  rubric: string;
  /** Every path the change touches, renames on both sides. */
  paths: string[];
  /** Lock files and whether they have a major or 0.x minor jump (risk 70 instead of 50). */
  lock_jumps: Record<string, boolean>;
  /** Changed lines, without those of completely summarised lock files, whose packages are counted instead. */
  lines: number;
  files: number;
  /** Per lock file, the packages that changed (every name of each); and how many packages changed in the completely summarised ones. Answers from the first 0.6 builds have neither. */
  lock_packages?: Record<string, string[]>;
  packages?: number;
  /** The last round's counting reviewers, the number of rounds, open advisory findings rated high. */
  reviewers: number;
  /** How many vendors those reviewers are from. Answers from the first 0.6 builds lack it. */
  reviewer_vendors?: number;
  rounds: number;
  open_high: number;
  /** Earlier closed reviews by the same author in the same repository, closed before this one started. */
  track: { n: number; approved: number; blocking_per_round: number };
}

export interface GateAnswer {
  answer: "pass" | "person";
  mode: "shadow" | "enforce";
  score: number | null;
  threshold: number;
  stops: string[];
  criteria: { name: string; score: number; weight: number; reasons: string }[];
  policy_hash: string;
}

export interface GateRecord extends GateAnswer {
  at: string;
  /** Without any user, password or query (as stored and printed). */
  repo: string;
  pr: string;
  target: string;
  target_sha: string;
  head: string;
  author: string;
  facts: GateFacts;
  /** The gate's settings the answer was computed with (its hash is policy_hash). */
  policy: GateConfig;
}

/** Paths that always need a person, besides the config's. CI and deploy files, migrations. */
export const ALWAYS_PERSON = [
  ".github/**",
  ".gitlab-ci.yml",
  ".gitlab/**",
  "bitbucket-pipelines.yml",
  ".circleci/**",
  ".buildkite/**",
  "azure-pipelines.yml",
  "Jenkinsfile",
  "deploy/**",
  ".deploy/**",
  "**/migrations/**",
];

/** Built-in risks, after the config's path rules; any other path is 30. */
const BUILT_IN_RISK: { pattern: string; risk: number }[] = [
  { pattern: "**/*.md", risk: 0 },
  { pattern: "docs/**", risk: 0 },
  { pattern: "test/**", risk: 0 },
  { pattern: "tests/**", risk: 0 },
  { pattern: "spec/**", risk: 0 },
  { pattern: "**/__tests__/**", risk: 0 },
  { pattern: "**/*.test.*", risk: 0 },
  { pattern: "**/*.spec.*", risk: 0 },
  { pattern: "**/*_test.*", risk: 0 },
];
const DEFAULT_RISK = 30;
/** What one package changed in a lock file counts for in the size of a change: its lines there are generated, nobody wrote them. */
export const LINES_PER_PACKAGE = 10;

/** A glob over a whole path: ** any folders, * within one name, ? one character; a trailing / means everything below. */
export function globMatch(pattern: string, file: string): boolean {
  const p = pattern.endsWith("/") ? `${pattern}**` : pattern;
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*" && p[i + 1] === "*") {
      if (p[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "s").test(file);
}

const CLOSED = new Set(["approved", "escalated", "awaiting_signoff"]);
const normalRemote = repoIdentity;

/** The policy as a hash: answers are compared only with answers under the same policy. */
export function policyHash(config: GateConfig): string {
  const { mode: _mode, ...policy } = config;
  return createHash("sha256").update(JSON.stringify(policy)).digest("hex").slice(0, 16);
}

/** A round that really happened: finished, with every reviewer done (none failed or canceled). */
const completed = (rd: Review["rounds"][number]) => Boolean(rd.finished_at) && rd.reviewers.length > 0 && rd.reviewers.every((r) => r.status === "done");

/**
 * Blocking findings a person never cleared, in one review: deferred or rejected (a repeat answer is
 * stored as rejected); accepted without a later completed round that re-reviewed the fix; or over
 * the limit and never answered (in any round: answering them was not required, so a later round's
 * silence does not settle them). Over-limit findings count as blocking. A sign-off clears them.
 */
export function openBlockers(
  r: Review,
  ctx: { repo: string; commits: Set<string>; base?: string; byId: Map<string, Review>; contains?: (head: string, commit: string) => boolean } | null = null,
): string[] {
  if (r.signoff) return [];
  const out: string[] = [];
  // A re-review counts when it completed and, for the gate, reviewed this pull request's commits in this repository.
  // raisedAt: the commit the finding was raised on; the re-review must include it.
  const reReviewed = (rd: Review["rounds"][number], raisedAt: string | undefined) => {
    if (!completed(rd)) return false;
    if (!ctx) return true;
    const later = rd.snapshot.git?.head_sha;
    if (!raisedAt || !later || !ctx.contains || !ctx.contains(later, raisedAt)) return false;
    // Only a round of the whole pull request (mode base) covers the fix; one commit or a working tree does not.
    const rg = rd.snapshot.git;
    // ...and from the pull request's own base: a comparison with a local branch moved onto the fix covers less.
    return Boolean(
      rg && rg.mode === "base" && ctx.base !== undefined && rg.base_sha === ctx.base && ctx.commits.has(rg.head_sha) && (rg.remote_url == null || normalRemote(rg.remote_url) === normalRemote(ctx.repo)),
    );
  };
  for (const [i, rd] of r.rounds.entries()) {
    for (const f of rd.findings) {
      if (!f.blocking && !f.over_limit) continue;
      const st = f.response?.status;
      if (st === "deferred" || st === "rejected") out.push(`${r.id}/${f.finding_id} was ${st}`);
      else if (st === "accepted" && !r.rounds.slice(i + 1).some((later) => reReviewed(later, rd.snapshot.git?.head_sha))) out.push(`${r.id}/${f.finding_id} was accepted, but no completed round of this pull request re-reviewed the fix`);
      else if (!st && (f.over_limit || i === r.rounds.length - 1)) out.push(`${r.id}/${f.finding_id} is open`);
    }
  }
  // Decisions carried by follows: blocking or over the limit, or unknown, and not settled by a person.
  for (const d of r.request.inherited ?? []) {
    if (d.status !== "deferred" && d.status !== "rejected") continue;
    // Settled by a person in the review it came from.
    const [source, finding] = d.ref.split("/");
    const origin = ctx?.byId.get(source);
    if (origin?.signoff) continue;
    // Before 0.6 a decision did not say what the finding was, and up to 0.8.1 it said nothing when it
    // was neither: then the finding itself tells. One that cannot be found counts as blocking.
    // Only two flags that are both plainly false clear it on their own (a damaged one may be missing).
    const clear = d.blocking === false && d.over_limit === false;
    const known = clear || d.blocking || d.over_limit ? d : origin?.rounds.flatMap((rd) => rd.findings).find((f) => f.finding_id === finding);
    if (!known || known.blocking || known.over_limit) out.push(`${d.ref} (carried) was ${d.status}`);
  }
  return out;
}

/**
 * The reviews of a pull request: one of their rounds reviewed one of its commits in this repository;
 * a round from before 0.6 (no remote recorded) counts too, rather than be missed.
 */
export function prReviews(all: Review[], reviewId: string, repo: string, commits: Set<string>): Review[] {
  return all.filter(
    (r) =>
      r.id === reviewId ||
      r.rounds.some((rd) => {
        const rg = rd.snapshot.git;
        if (!rg) return false;
        const legacy = rg.remote_url === undefined || rg.remote_url === null;
        if (!legacy && normalRemote(rg.remote_url) !== normalRemote(repo)) return false;
        if (commits.has(rg.head_sha)) return true;
        // Before 0.6, mode commit recorded the checked-out HEAD, not the commit reviewed; its base_ref
        // ("<first 12 characters>^") still names the reviewed commit.
        const reviewed = legacy && rg.mode === "commit" ? rg.base_ref?.match(/^([0-9a-f]{7,64})\^$/)?.[1] : undefined;
        return Boolean(reviewed && [...commits].some((c) => c.startsWith(reviewed)));
      }),
  );
}

/**
 * A review's state as its history shows it at a moment: later events (a sign-off, another round)
 * cannot change what counted then. escalated: it was escalated at some point up to then.
 */
export function stateAt(r: Review, at: string): { state: string | null; escalated: boolean } {
  let state: string | null = null;
  let escalated = false;
  for (const h of r.history) {
    if (h.at > at) break;
    const said = h.detail?.match(/state (approved|escalated|awaiting_signoff|changes_requested|failed)\b/)?.[1];
    if ((h.event === "round_finished" || h.event === "closed_by_author") && said) state = said;
    if (h.event === "signed_off") state = "approved";
    if (h.event === "canceled") state = "canceled";
    if (state === "escalated") escalated = true;
  }
  return { state, escalated };
}

/** Advisory findings rated high, in any round, that the author never accepted (answering them is not required). */
export function openHighAdvisories(r: Review): number {
  return r.rounds.reduce((n, rd) => n + rd.findings.filter((f) => !f.blocking && f.impact === "high" && f.response?.status !== "accepted").length, 0);
}

/** When a review first reached a closed state, from its history (which only grows), or null. */
export function closedAt(r: Review): string | null {
  for (const h of r.history) {
    if (h.event === "closed_by_author" || h.event === "signed_off") return h.at;
    if (h.event === "round_finished" && /state (approved|escalated|awaiting_signoff)$/.test(h.detail ?? "")) return h.at;
  }
  return null;
}

/** Approved without ever being escalated (a sign-off after an escalation is a person's decision, not the author's record). */
export function approvedClean(r: Review): boolean {
  if (r.state !== "approved") return false;
  if (r.signoff?.from_state === "escalated") return false;
  return !r.history.some((h) => /state escalated$/.test(h.detail ?? ""));
}

/**
 * The facts for one gate call: the review must have reviewed exactly the pull request CI names,
 * and everything else about it and its history is read here, once.
 */
export function gateFacts(req: GateRequest, review: Review, all: Review[], reviewDir: (id: string) => string, unreadable: string[] = [], hidden: HiddenRule[] = []): GateFacts {
  const stops: string[] = [];
  const lockPackages: Record<string, string[]> = {};
  const round = review.rounds.at(-1);
  const g = round?.snapshot.git;
  const facts: GateFacts = { stops, rubric: review.request.rubric, paths: [], lock_jumps: {}, lines: 0, files: 0, lock_packages: lockPackages, packages: 0, reviewers: 0, reviewer_vendors: 0, rounds: review.rounds.length, open_high: 0, track: { n: 0, approved: 0, blocking_per_round: 0 } };
  if (!round || !g) {
    stops.push("the review is not of a git change");
    return facts;
  }
  if (g.coverage === undefined || g.locks === undefined || g.remote_url === undefined) {
    stops.push("the review was made by a review-bus older than 0.6 and lacks what the gate needs");
    return facts;
  }

  // A review that cannot be read might be one of this pull request's: its findings cannot be excluded.
  for (const u of unreadable) stops.push(`review ${u} cannot be read, so its findings cannot be checked`);

  // 1. The review is approved, not a draft.
  if (review.state !== "approved") stops.push(`the review is ${review.state}, not approved`);
  if (review.request.stage === "draft") stops.push("the review was a draft (draft rules block only critical findings)");

  // 2. Exactly this pull request.
  const mode = review.request.artifact?.git?.mode;
  let commits: string[] = [];
  let prBase: string | undefined;
  if (normalRemote(req.repo) !== normalRemote(g.remote_url) || !normalRemote(req.repo)) stops.push(`the review's repository (${g.remote_url ?? "none"}) is not ${plainRemote(req.repo)}`);
  else if (mode !== "base" && mode !== "commit") stops.push(`the review was of mode ${mode}, not of the pull request's commits`);
  else if (mode === "base" && ![req.target, `origin/${req.target}`, `refs/remotes/origin/${req.target}`, `refs/heads/${req.target}`].includes(g.base_ref ?? "")) {
    stops.push(`the review compared with ${g.base_ref}, the pull request's target is ${req.target}`);
  } else {
    try {
      const pr = pullRequestRange(g.repo_root, req.target_sha, req.head);
      commits = pr.commits;
      prBase = pr.base_sha;
      const reviewed = createHash("sha256").update(readFileSync(path.join(reviewDir(review.id), g.patch_file))).digest("hex");
      if (g.head_sha !== pr.head_sha) stops.push(`the review is of head ${g.head_sha.slice(0, 12)}, the pull request's head is ${pr.head_sha.slice(0, 12)}`);
      else if (g.base_sha !== pr.base_sha) stops.push(`the review compared with ${g.base_sha.slice(0, 12)}, the pull request starts at ${pr.base_sha.slice(0, 12)}`);
      else if (mode === "commit" && pr.commits.length !== 1) stops.push(`the review was of one commit, the pull request has ${pr.commits.length}`);
      else if (reviewed !== pr.patch_sha256 && !g.hidden?.changed) stops.push("the reviewed patch is not the pull request's patch");
    } catch (err) {
      stops.push(`the pull request could not be checked: ${(err as Error).message}`);
    }
  }

  // 3. Reviewers: headless ones, none from the author's vendor, all approving. How many are needed is policy (decide).
  const runs = round.reviewers;
  if (runs.some((r) => r.status !== "done" || r.verdict !== "approve")) stops.push("not every reviewer of the last round approved");
  const KNOWN = ["anthropic", "openai", "google"];
  if (!KNOWN.includes(req.author)) stops.push(`CI's author vendor (${req.author}) is not a known vendor`);
  // Any reviewer of the author's vendor, pull reviewers included, is a stop; counting is separate.
  if (runs.some((r) => r.vendor === req.author)) stops.push(`a reviewer is from the author's vendor (${req.author})`);
  // A reviewer counts only with a known vendor: "other" (a command adapter without one) proves no independence.
  // Headless adapters only, by name: a missing or unknown adapter (a damaged record) does not count.
  const counting = runs.filter((r) => ["codex", "codex-review", "claude", "agy", "command"].includes(r.adapter) && r.status === "done" && r.verdict === "approve" && ["anthropic", "openai", "google"].includes(r.vendor));
  // By name: a reviewer listed twice in default_reviewers is one reviewer.
  facts.reviewers = new Set(counting.map((r) => r.name)).size;
  facts.reviewer_vendors = new Set(counting.map((r) => r.vendor)).size;

  // 4. The author, as CI knows it.
  const a = review.author;
  if (a.vendor_source !== "client" || !a.vendor || !KNOWN.includes(a.vendor)) stops.push(`the author's vendor was ${a.vendor_source === "declared" ? "declared by the author" : "not recognised"}`);
  else if (a.vendor !== req.author) stops.push(`the review's author vendor (${a.vendor}) is not CI's (${req.author})`);

  // 5. Blockers across the pull request's reviews (with or without follows) and their follows chains.
  const byId = new Map(all.map((r) => [r.id, r]));
  const prSet = new Set(commits);
  const history = prReviews(all, review.id, req.repo, prSet);
  const seen = new Set<string>();
  const visit = (r: Review) => {
    if (seen.has(r.id)) return;
    seen.add(r.id);
    const contains = (h: string, c: string) => {
      try {
        return containsCommit(g.repo_root, h, c);
      } catch {
        return false;
      }
    };
    stops.push(...openBlockers(r, { repo: req.repo, commits: prSet, base: prBase, byId, contains }).map((b) => `blocking finding ${b}`));
    if (r.request.follows) {
      const f = byId.get(r.request.follows);
      if (!f) stops.push(`${r.id} follows ${r.request.follows}, which cannot be read`);
      else visit(f);
    }
  };
  for (const r of history) visit(r);

  // 6. Everything reviewers were not shown.
  for (const f of g.files) {
    for (const p of [f.path, ...(f.old_path !== undefined ? [f.old_path] : [])]) facts.paths.push(p);
    if (f.submodule) stops.push(`${f.path} is a submodule pointer: the code it brings in was not reviewed`);
    if (f.undecodable) stops.push(`${f.path}: the name is not valid UTF-8`);
    if (f.path === ".gitmodules" || f.old_path === ".gitmodules") stops.push(".gitmodules changed");
  }
  facts.files = g.files.length;
  facts.lines = g.insertions + g.deletions;
  // No setting lifts this: otherwise a change could hide there.
  if (g.hidden && g.hidden.changed !== 0) stops.push(`${g.hidden.changed} changed file(s) are kept from reviewers by hidden_paths, so nobody reviewed them`);
  // Hidden since the review: reviewers saw them, but such a change is still the owner's to look at.
  if (hidden.length && rulesHash(hidden) !== round.snapshot.hidden_rules) {
    try {
      const now = changedHidden(g, hidden);
      const more = now === null ? "all" : now - (g.hidden?.changed ?? 0);
      if (more === "all" || more > 0) stops.push(`${more} changed file(s) are kept from reviewers by hidden_paths added since the review`);
    } catch (err) {
      stops.push(`hidden_paths changed since the review and could not be checked: ${(err as Error).message}`);
    }
  }
  for (const c of g.coverage.cut) stops.push(`the diff of ${c} was cut by the prompt's size limit`);
  for (const l of g.coverage.left_out) if (l.reason === "binary") stops.push(`${l.path} is binary; its content was not shown`);
  const records = new Map(g.locks.map((l) => [l.path, l]));
  for (const l of g.coverage.left_out) if (l.reason === "lockfile" && !records.has(l.path)) stops.push(`${l.path}: no lock file summary`);
  for (const l of g.locks) {
    if (l.status === "not_summarised" || !l.complete) stops.push(`${l.path}: the lock file summary is not complete${l.reason ? ` (${l.reason})` : ""}`);
    if (l.other_changes) stops.push(`${l.path}: something besides versions, sources and checksums changed`);
    const m = l.marks;
    if (m?.downgrade) stops.push(`${l.path}: ${m.downgrade} downgrade(s)`);
    if (m?.swapped) stops.push(`${l.path}: ${m.swapped} changed source or checksum at the same version`);
    if (m?.runs_code) stops.push(`${l.path}: ${m.runs_code} package(s) newly run code on install or load`);
    if (m?.order_unknown) stops.push(`${l.path}: ${m.order_unknown} version change(s) that cannot be ordered`);
    facts.lock_jumps[l.path] = Boolean(m && (m.major || m.zero_minor));
    // Names are checked against the policy whatever the summary's state; only a complete summary's
    // packages stand in for the file's lines (any other file keeps its lines, and is a stop above).
    // Counts from a damaged record must not make the change look smaller.
    const names = Array.isArray(l.packages) && l.packages.every((n) => typeof n === "string") ? l.packages : null;
    if (names) lockPackages[l.path] = names;
    const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
    // Entries in the summary are about packages: with any, there is at least one name.
    const listed = l.counts ? Object.values(l.counts).some((n) => n !== 0) : l.status !== "unchanged";
    if (l.complete && names && count(l.packages_changed) && count(l.lines) && l.lines <= facts.lines && l.packages_changed <= names.length && (names.length > 0) === (l.packages_changed > 0) && (names.length > 0 || !listed)) {
      facts.packages = (facts.packages ?? 0) + l.packages_changed;
      facts.lines -= l.lines;
    } else if (l.complete) stops.push(`${l.path}: the review has no usable record of which packages changed (damaged, or from an older review-bus)`);
  }

  // 7. Evidence and track record.
  facts.open_high = openHighAdvisories(review);
  const started = review.created_at;
  // Membership and approval as the reviews stood when this review started.
  const earlier = all.filter(
    (r) =>
      r.id !== review.id &&
      CLOSED.has(stateAt(r, started).state ?? "") &&
      r.author.vendor === a.vendor &&
      r.author.client === a.client &&
      normalRemote(r.rounds.at(-1)?.snapshot.git?.remote_url) === normalRemote(req.repo),
  );
  const rounds = earlier.reduce((n, r) => n + r.rounds.length, 0);
  const blocking = earlier.reduce((n, r) => n + r.rounds.reduce((m, rd) => m + rd.findings.filter((f) => f.blocking).length, 0), 0);
  facts.track = {
    n: earlier.length,
    approved: earlier.filter((r) => {
      const s = stateAt(r, started);
      return s.state === "approved" && !s.escalated;
    }).length,
    blocking_per_round: rounds ? blocking / rounds : 0,
  };
  return facts;
}

const round1 = (x: number) => Math.round(x * 10) / 10;

/** The answer for facts under a policy. Pure: the same facts and policy give the same answer. */
export function decide(facts: GateFacts, config: GateConfig): GateAnswer {
  const stops = [...facts.stops];
  if (!config.rubrics.includes(facts.rubric)) stops.push(`the rubric ${facts.rubric} is not on the gate's list (${config.rubrics.join(", ")})`);
  if (facts.reviewers < config.min_reviewers) stops.push(`the last round had ${facts.reviewers} approving reviewer(s) that count; at least ${config.min_reviewers} needed (gate.min_reviewers)`);
  // The first 0.6 builds recorded a stop of their own when there were not two vendors.
  const vendors = facts.reviewer_vendors ?? facts.reviewers;
  if (config.min_reviewers >= 2 && vendors < 2) stops.push("the reviewers were not from at least two vendors");
  const always = [...ALWAYS_PERSON, ...config.always_person];
  // An answer from before the packages were recorded can be replayed only when it had no lock file.
  if (!facts.lock_packages && facts.paths.some((p) => LOCKFILE.test(p))) stops.push("the answer was recorded without the lock files' packages, so this policy cannot be checked against it");
  const packages = facts.packages ?? 0;
  for (const [file, names] of Object.entries(facts.lock_packages ?? {})) {
    // Case does not tell packages apart. Names come from the file: cleaned before they are shown.
    const hits = names.flatMap((n) => {
      const rule = config.always_person_packages.find((p) => globMatch(p.toLowerCase(), n.toLowerCase()));
      return rule ? [`${clean(n, 120)} (${rule})`] : [];
    });
    if (hits.length) stops.push(`${file} changes ${hits.length} package name(s) on the always-person list: ${hits.slice(0, 10).join(", ")}${hits.length > 10 ? ", ..." : ""}`);
  }
  const risks = [...config.path_rules, ...BUILT_IN_RISK];
  let highest = 0;
  const riskReasons: string[] = [];
  for (const p of facts.paths) {
    const hit = always.find((a) => globMatch(a, p));
    if (hit) stops.push(`${p} is on the always-person list (${hit})`);
    // Any configured rule of risk 100 that matches is a stop, whatever rule comes first.
    const configured = config.path_rules.filter((r) => globMatch(r.pattern, p));
    if (configured.some((r) => r.risk >= 100)) stops.push(`${p} has risk 100`);
    let risk: number;
    // Lock files: the built-in 50 or 70, or a configured risk if higher.
    if (LOCKFILE.test(p)) risk = Math.max(facts.lock_jumps[p] ? 70 : 50, ...configured.map((r) => r.risk));
    else risk = risks.find((r) => globMatch(r.pattern, p))?.risk ?? DEFAULT_RISK;
    if (risk > highest) {
      highest = risk;
      riskReasons.splice(0, riskReasons.length, `${p} risk ${risk}`);
    }
  }

  const w = config.weights;
  // A second reviewer adds evidence only when it is from another vendor.
  const few = vendors < 2 ? 20 : facts.reviewers === 2 ? 10 : 0;
  const evidence = Math.max(0, 100 - few - 15 * Math.max(0, facts.rounds - 1) - Math.min(30, 10 * facts.open_high));
  const size = facts.lines + LINES_PER_PACKAGE * packages;
  const scopeBase = size <= 50 ? 100 : size <= 200 ? 85 : size <= 500 ? 60 : size <= 1000 ? 35 : 10;
  const scope = Math.max(0, scopeBase - (facts.files > 15 ? 10 : 0));
  const blast = 100 - highest;
  const t = facts.track;
  const trackScore = t.n < 10 ? 50 : Math.max(0, Math.min(100, (100 * t.approved) / t.n - 5 * t.blocking_per_round));
  const trackWeight = (w.track_record * Math.min(t.n, 10)) / 10;
  const criteria: GateAnswer["criteria"] = [
    { name: "review evidence", score: evidence, weight: w.evidence, reasons: `${facts.reviewers} reviewer(s) from ${vendors} vendor(s), ${facts.rounds} round(s), ${facts.open_high} open advisory finding(s) rated high` },
    { name: "change scope", score: scope, weight: w.scope, reasons: `${facts.lines} line(s) in ${facts.files} file(s)${packages ? `, and ${packages} package(s) in lock files at ${LINES_PER_PACKAGE} lines each` : ""}` },
    { name: "blast radius", score: blast, weight: w.blast_radius, reasons: riskReasons.join("; ") || "no paths" },
    { name: "author track record", score: trackScore, weight: trackWeight, reasons: t.n < 10 ? `${t.n} earlier review(s), fewer than 10: neutral` : `${t.approved} of ${t.n} earlier reviews approved, ${round1(t.blocking_per_round)} blocking finding(s) per round` },
  ];
  for (const c of config.criteria) {
    let score = 100;
    const why: string[] = [];
    for (const p of facts.paths) {
      const hit = c.paths.find((r) => globMatch(r.pattern, p));
      if (hit && hit.score < score) {
        score = hit.score;
        why.splice(0, why.length, `${p}: ${hit.score}`);
      }
    }
    if (c.size.length) {
      const bracket = c.size.find((b) => size <= b.max_lines);
      const s = bracket ? bracket.score : 0;
      if (s < score) {
        score = s;
        why.splice(0, why.length, `size ${size}: ${s}`);
      }
    }
    criteria.push({ name: c.name, score, weight: c.weight, reasons: why.join("; ") || "no rule matched" });
  }
  const total = criteria.reduce((n, c) => n + c.weight, 0);
  const exact = total ? criteria.reduce((n, c) => n + c.score * c.weight, 0) / total : 0;
  // The comparison uses the exact average; only what is shown is rounded (74.975 is below 75).
  const pass = stops.length === 0 && exact >= config.threshold;
  return {
    answer: pass ? "pass" : "person",
    mode: config.mode,
    score: round1(exact),
    threshold: config.threshold,
    stops: [...new Set(stops)],
    criteria: criteria.map((c) => ({ ...c, score: round1(c.score), weight: round1(c.weight) })),
    policy_hash: policyHash(config),
  };
}

/** Exit code of rb gate: 3 in shadow mode whatever the answer, so a shadow run is never read as permission. */
export function exitCode(a: GateAnswer): number {
  return a.mode === "shadow" ? 3 : a.answer === "pass" ? 0 : 1;
}

export function renderAnswer(r: GateRecord): string {
  const head =
    r.mode === "shadow" ? `Gate (shadow mode): would ${r.answer === "pass" ? "pass" : "ask a person"}` : `Gate: ${r.answer === "pass" ? "PASS" : "a person must decide"}`;
  const lines = [
    `${head}  (${r.repo} PR ${r.pr}, head ${r.head}, policy ${r.policy_hash})`,
    ...(r.answer === "person" && r.score !== null && r.score >= r.threshold && !r.stops.length ? ["(The score shown is rounded; the exact average is below the threshold.)"] : []),
    `Score ${r.score ?? "-"} (threshold ${r.threshold})`,
    ...r.criteria.map((c) => `  ${c.name}: ${c.score} x ${round1(c.weight)}  (${c.reasons})`),
    r.stops.length ? "Hard stops:" : "Hard stops: none",
    ...r.stops.map((s) => `  - ${s}`),
  ];
  return lines.join("\n");
}

// Outcomes: what really happened to a pull request, recorded by the owner for shadow mode.
export type Outcome = "merged" | "fixed" | "rejected";
export interface OutcomeRecord {
  at: string;
  repo: string;
  pr: string;
  head: string;
  outcome: Outcome;
}

export function recordOutcome(file: string, o: OutcomeRecord): void {
  appendFileSync(file, `${JSON.stringify(o)}\n`, { mode: 0o600 });
}

/** The recorded outcomes, and every line that is not a valid outcome (file:line), so damage is never silent. */
export function readOutcomes(file: string): { records: OutcomeRecord[]; damaged: string[] } {
  if (!existsSync(file)) return { records: [], damaged: [] };
  const records: OutcomeRecord[] = [];
  const damaged: string[] = [];
  for (const [i, l] of readFileSync(file, "utf8").split("\n").entries()) {
    if (!l.trim()) continue;
    try {
      const o = JSON.parse(l) as OutcomeRecord;
      // A real moment: the date must survive a round trip (no February 30).
      const ms = typeof o.at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(o.at) ? Date.parse(o.at) : NaN;
      const ok =
        [o.repo, o.pr, o.head].every((x) => typeof x === "string" && x.trim() !== "") &&
        FULL_COMMIT.test(o.head) &&
        !Number.isNaN(ms) &&
        new Date(ms).toISOString().slice(0, 10) === o.at.slice(0, 10) &&
        ["merged", "fixed", "rejected"].includes(o.outcome);
      if (!ok) throw new Error("bad");
      records.push(o);
    } catch {
      damaged.push(`${file}:${i + 1}`);
    }
  }
  return { records, damaged };
}

/**
 * Shadow history per pull request: every recorded answer (recomputed under the current policy with
 * replay) next to the outcomes recorded for the same head, and the pass counts under the
 * current policy. A pull request counts when an answer under this policy has an outcome for its
 * head; it passed when such an answer passed; a false pass is a pass whose head was then fixed or
 * rejected, even if a later head merged. Damaged outcome lines make the counts incomplete.
 */
export function history(reviews: Review[], outcomes: { records: OutcomeRecord[]; damaged: string[] }, config: GateConfig, replay: boolean, unreadable: string[] = []) {
  const hash = policyHash(config);
  const prs = new Map<string, { repo: string; pr: string; answers: { head: string; at: string; answer: string; policy: string; review: string }[]; outcomes: OutcomeRecord[] }>();
  const keyOf = (repo: string, pr: string) => `${normalRemote(repo)}#${pr}`;
  for (const r of reviews) {
    for (const g of r.gate ?? []) {
      const k = keyOf(g.repo, g.pr);
      if (!prs.has(k)) prs.set(k, { repo: g.repo, pr: g.pr, answers: [], outcomes: [] });
      const a = replay ? decide(g.facts, config) : g;
      prs.get(k)!.answers.push({ head: g.head, at: g.at, answer: a.answer, policy: replay ? hash : g.policy_hash, review: r.id });
    }
  }
  for (const o of outcomes.records) prs.get(keyOf(o.repo, o.pr))?.outcomes.push(o);
  let counted = 0;
  let passes = 0;
  let falsePasses = 0;
  for (const p of prs.values()) {
    // An answer meets an outcome recorded for the same head, at or after the answer.
    const evaluated = p.answers
      .filter((a) => a.policy === hash)
      // Compared as moments, not as text (10:00:00.5Z and 10:00:00.500Z are the same).
      .flatMap((a) => p.outcomes.filter((o) => o.head === a.head && Date.parse(o.at) >= Date.parse(a.at)).map((o) => ({ a, o })));
    if (!evaluated.length) continue;
    counted++;
    if (evaluated.some(({ a }) => a.answer === "pass")) passes++;
    if (evaluated.some(({ a, o }) => a.answer === "pass" && o.outcome !== "merged")) falsePasses++;
  }
  // A review that cannot be read may hold the answer behind a false pass: the counts are then not complete.
  const damaged = [...outcomes.damaged, ...unreadable.map((u) => `review ${u}`)];
  return { policy: hash, prs: [...prs.values()], counted, passes, false_passes: falsePasses, damaged, complete: damaged.length === 0 };
}
