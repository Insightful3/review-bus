#!/usr/bin/env node
// rb: review-bus for people. Same engine and storage as the MCP server.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { INLINE_MAX_CHARS } from "./inline.js";
import { checkAgyReviewers } from "./agy-check.js";
import { loadConfig, VERSION } from "./config.js";
import { Engine, isActive, onlyPullLeft } from "./engine.js";
import type { GitSpec } from "./git.js";
import type { Stage } from "./policy.js";
import { Effort, type ReviewerSpec } from "./settings.js";
import { renderSummary } from "./store.js";
import { checkRubricPath, listRubrics } from "./rubrics.js";
import { exitCode as gateExit, renderAnswer } from "./gate.js";
import type { AuthorInfo, Review, ReviewState } from "./types.js";

const USAGE = `rb: submit work for review by other agents, and answer the findings.

Usage:
  rb submit <file> --rubric <name> --intent <text> [options]
  rb submit - [--name <file name>] --rubric <name> --intent <text> [options]   (document from stdin)
  rb submit --git <repo> [--mode uncommitted|base|commit|all] [--base <branch>] [--commit <sha>] --rubric <name> --intent <text> [options]
  rb submit --page <url> [--page <url>...] --rubric webpage --intent <text> [options]
  rb status <review_id>
  rb show <review_id>
  rb list [--state <state>] [--limit <n>]
  rb respond <review_id> <finding_id>=<accepted|rejected|deferred>[:note] ... [--resubmit] [--artifact <file>]
                                       (or <finding_id>=repeat:<earlier id>, for a point decided before)
  rb signoff <review_id> --by <your name> [--note <text>]
  rb cancel <review_id>
  rb pending [--reviewer <name>]
  rb claim <review_id> <reviewer> --by <your name>
  rb post <review_id> <reviewer> (--file <answer.json> | --decline <reason>) [--model <model>] [--token-stdin]
  rb release <review_id> <reviewer> --claim-id <id> --by <your name>
  rb gate <review_id> --repo <url> --pr <number> --target <branch> --target-sha <sha> --head <sha> --author <vendor>
  rb gate --record <merged|fixed|rejected> --repo <url> --pr <number> --head <sha>
  rb gate --history [--replay]
  rb rubrics
  rb hidden [folder]                   (what hidden_paths in the config keeps from reviewers in this repository)
  rb rubric-check <folder>
  rb check-agy                         (can an Antigravity reviewer read outside its review folder? one model call per agy reviewer)
  rb serve [--port 7777] [--host 127.0.0.1]
  rb --version

Submit options:
  --reviewer <name[:model[:effort]]>   repeatable; default: default_reviewers from config
  --page <url>                         repeatable; render and screenshot (start your dev server first)
  --related <file>                     repeatable; compare against, not under review
  --assumption <text>                  repeatable
  --criterion <text>                   repeatable
  --stage draft|pre-merge|release      default pre-merge
  --follows <review_id>                an earlier, closed review of the same work: its decisions go to the reviewers

submit and respond --resubmit wait until the reviewers finish (Ctrl-C cancels the review), or
until only pull reviewers are left (then check back with rb status).
pending, claim and post are for pull reviewers (type "pull" in config): a person or another agent
fetches the work and answers with reviewer output JSON (claim prints the prompt and the schema).
post asks for the claim token without showing it; scripts pass it in REVIEW_BUS_CLAIM_TOKEN or on
standard input with --token-stdin (never as an argument: it would land in shell history).
gate says whether a reviewed pull request may merge without a person; it never merges. CI passes the
values it read from the pull request itself. Exit codes of gate: 3 in shadow mode (whatever the answer),
0 pass and 1 a person must decide in enforce mode, 2 error. --record notes what really happened to a pull
request; --history lists answers next to outcomes, with --replay recomputed under the current settings.
Exit codes: 0 approved or awaiting sign-off, 2 changes requested, escalated or failed, 1 error.
Config: REVIEW_BUS_CONFIG, else ~/.review-bus/config.json.`;

/** A person at the terminal: no vendor, so no reviewer is filtered out and no note is added. */
const PERSON: AuthorInfo = { client: "rb", vendor: null, vendor_source: "person" };

/** rb gate's errors exit 2: exit 1 means "a person must decide" there, and an error must never read as an answer. */
let failCode = 1;
function fail(msg: string): never {
  console.error(`rb: ${msg}`);
  process.exit(failCode);
}

function parseReviewer(s: string): ReviewerSpec {
  const [name, model, effort] = s.split(":");
  if (!name) fail(`bad --reviewer "${s}"`);
  if (effort && !Effort.safeParse(effort).success) fail(`bad effort "${effort}" in --reviewer ${s}`);
  return { name, ...(model ? { model } : {}), ...(effort ? { effort: effort as Effort } : {}) };
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (data += d));
    process.stdin.on("end", () => resolve(data));
  });
}

/** Reads a line from the terminal without echoing it. */
function askHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY) fail("no terminal to ask for the claim token: set REVIEW_BUS_CLAIM_TOKEN or use --token-stdin");
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void };
    let asked = false;
    out._writeToOutput = (s: string) => {
      if (!asked) {
        process.stderr.write(s);
        asked = true;
      }
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stderr.write("\n");
      resolve(answer);
    });
  });
}

function exitCodeFor(state: ReviewState): number {
  return state === "approved" || state === "awaiting_signoff" ? 0 : 2;
}

/** Waits for the round in this process, printing each reviewer as it finishes. Ctrl-C cancels. */
async function follow(engine: Engine, id: string): Promise<Review> {
  // Ctrl-C cancels the review and waits until its reviewers have really stopped (a reviewer that
  // ignores SIGTERM is killed after 5 s); a second Ctrl-C exits at once.
  let interrupted = false;
  const onInt = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    try {
      engine.cancel(id);
      console.error(`\nrb: canceling ${id}, waiting for reviewers to stop (Ctrl-C again to quit now)`);
    } catch {
      /* already finished */
    }
    void engine.settled(id).then(() => {
      console.error(`rb: canceled ${id}`);
      process.exit(130);
    });
  };
  process.on("SIGINT", onInt);
  const reported = new Set<string>();
  const t0 = Date.now();
  let review = engine.get(id);
  const round = review.rounds.at(-1);
  console.error(
    review.state === "submitted"
      ? `rb: ${id} taking the snapshot (rendering pages)`
      : round
        ? `rb: ${id} round ${round.n}, reviewers: ${round.reviewers.map((r) => r.label).join(", ")}`
        : `rb: ${id} ${review.state} before its first round`,
  );
  while (isActive(review.state) && !interrupted && !onlyPullLeft(review)) {
    await engine.waitFor(id, 5);
    review = engine.get(id);
    for (const r of review.rounds.at(-1)?.reviewers ?? []) {
      if ((r.status === "done" || r.status === "failed") && !reported.has(r.name)) {
        reported.add(r.name);
        console.error(`rb: ${r.label} ${r.status}${r.error ? `: ${r.error}` : ""} (${Math.round((Date.now() - t0) / 1000)} s)`);
      }
    }
  }
  if (interrupted) await new Promise(() => {}); // the Ctrl-C handler exits once reviewers stopped
  if (onlyPullLeft(review)) {
    const waiting = review.rounds.at(-1)!.reviewers.filter((r) => r.status === "waiting" || r.status === "running").map((r) => r.name);
    console.error(`rb: waiting for pull reviewer(s) ${waiting.join(", ")}; check back with rb status ${id}`);
  }
  process.off("SIGINT", onInt);
  return review;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "gate" || cmd === "check-agy") failCode = 2;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    return;
  }
  if (cmd === "--version" || cmd === "-v") {
    console.log(VERSION);
    return;
  }
  const { values: v, positionals: pos } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      rubric: { type: "string" },
      intent: { type: "string" },
      git: { type: "string" },
      mode: { type: "string" },
      base: { type: "string" },
      commit: { type: "string" },
      reviewer: { type: "string", multiple: true },
      page: { type: "string", multiple: true },
      related: { type: "string", multiple: true },
      assumption: { type: "string", multiple: true },
      criterion: { type: "string", multiple: true },
      stage: { type: "string" },
      state: { type: "string" },
      limit: { type: "string" },
      resubmit: { type: "boolean" },
      artifact: { type: "string" },
      by: { type: "string" },
      note: { type: "string" },
      token: { type: "string" },
      "token-stdin": { type: "boolean" },
      "claim-id": { type: "string" },
      file: { type: "string" },
      decline: { type: "string" },
      model: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      name: { type: "string" },
      follows: { type: "string" },
      repo: { type: "string" },
      pr: { type: "string" },
      target: { type: "string" },
      "target-sha": { type: "string" },
      head: { type: "string" },
      author: { type: "string" },
      record: { type: "string" },
      history: { type: "boolean" },
      replay: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  // rb submit --help (or -h after any command) shows the help instead of running the command.
  if (v.help) {
    console.log(USAGE);
    // For gate, never exit 0: a CI job reading 0 as "pass" must not get it from a help text.
    // For check-agy, 0 would mean that the lock was proven.
    if (cmd === "gate" || cmd === "check-agy") process.exitCode = 2;
    return;
  }
  // Checking a rubric needs no config (a pack author may not have one).
  if (cmd === "rubric-check") {
    if (!pos[0]) fail("rubric-check needs a rubric file or a pack folder");
    let bad = 0;
    for (const { file, problems } of checkRubricPath(path.resolve(pos[0]))) {
      console.log(`${problems.length ? "FAIL" : "ok  "}  ${file}`);
      for (const p of problems) console.log(`      ${p}`);
      if (problems.length) bad++;
    }
    process.exitCode = bad ? 2 : 0;
    return;
  }
  if (cmd === "check-agy") {
    // 2 (proves nothing) also for a config that cannot be read: 1 means that a file was read.
    try {
      process.exitCode = await checkAgyReviewers(loadConfig());
    } catch (err) {
      console.error(`The check could not run: ${(err as Error).message}`);
      process.exitCode = 2;
    }
    return;
  }
  if (cmd === "hidden") {
    const { hiddenReport } = await import("./git.js");
    console.log(hiddenReport(path.resolve(pos[0] ?? "."), loadConfig().hidden_paths));
    return;
  }
  const engine = new Engine(loadConfig());
  const id = () => pos[0] ?? fail(`${cmd} needs a review_id`);

  switch (cmd) {
    case "submit": {
      if (!v.rubric) fail("submit needs --rubric");
      if (!v.intent) fail("submit needs --intent");
      const stage = (v.stage ?? "pre-merge") as Stage;
      if (!["draft", "pre-merge", "release"].includes(stage)) fail(`bad --stage "${stage}"`);
      let artifact: { path?: string; git?: GitSpec; text?: { name: string; content: string } } | null = null;
      if (v.git) {
        const mode = (v.mode ?? "uncommitted") as GitSpec["mode"];
        if (!["uncommitted", "base", "commit", "all"].includes(mode)) fail(`bad --mode "${mode}"`);
        artifact = { git: { repo: v.git, mode, ...(v.base ? { base: v.base } : {}), ...(v.commit ? { commit: v.commit } : {}) } };
      } else if (pos[0] === "-") {
        // The document from standard input, sent as text (.md unless --name says .txt).
        if (process.stdin.isTTY) fail("submit - reads the document from standard input; pipe it in, for example: cat post.md | rb submit - ...");
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const c of process.stdin) {
          size += (c as Buffer).length;
          // A character is at most 4 bytes: past this the text is surely over the limit.
          if (size > INLINE_MAX_CHARS * 4) fail(`The document on standard input is longer than ${INLINE_MAX_CHARS} characters. Give a path instead.`);
          chunks.push(c as Buffer);
        }
        artifact = { text: { name: v.name ?? "stdin.md", content: Buffer.concat(chunks).toString("utf8") } };
      } else if (pos[0]) {
        artifact = { path: path.resolve(pos[0]) };
      }
      const review = await engine.submit(
        {
          artifact,
          pages: v.page ?? [],
          related: (v.related ?? []).map((r) => path.resolve(r)),
          rubric: v.rubric,
          intent: v.intent,
          assumptions: v.assumption ?? [],
          criteria: v.criterion ?? [],
          reviewers: (v.reviewer ?? []).map(parseReviewer),
          stage,
          ...(v.follows ? { follows: v.follows } : {}),
        },
        PERSON,
      );
      const done = await follow(engine, review.id);
      console.log(renderSummary(done, true));
      process.exitCode = exitCodeFor(done.state);
      return;
    }
    case "status": {
      const r = engine.get(id());
      const round = r.rounds.at(-1);
      const blocking = round?.findings.filter((f) => f.blocking) ?? [];
      console.log(`${r.id}  ${r.state}  round ${round?.n ?? 0}`);
      for (const x of round?.reviewers ?? []) console.log(`  ${x.label}: ${x.status}${x.error ? ` (${x.error})` : ""}`);
      console.log(`  findings: ${blocking.length} blocking (${blocking.filter((f) => !f.response).length} unanswered), ${(round?.findings.length ?? 0) - blocking.length} advisory`);
      return;
    }
    case "show": {
      const r = engine.get(id());
      console.log(readFileSync(path.join(engine.store.dir(r.id), "report.md"), "utf8"));
      return;
    }
    case "list": {
      const state = v.state as ReviewState | undefined;
      for (const r of engine.list(state, Number(v.limit ?? 20))) {
        console.log(`${r.id}  ${r.state.padEnd(17)}  r${r.rounds.length}  ${r.request.rubric.padEnd(14)}  ${r.created_at.slice(0, 16).replace("T", " ")}`);
      }
      return;
    }
    case "respond": {
      const reviewId = id();
      const responses = pos.slice(1).map((p) => {
        const rep = p.match(/^(r\d+\.f\d+)=repeat:(\S+)$/);
        if (rep) return { finding_id: rep[1], status: "repeat" as const, repeat_of: rep[2] };
        const m = p.match(/^(r\d+\.f\d+)=(accepted|rejected|deferred)(?::([\s\S]*))?$/);
        if (!m) fail(`bad answer "${p}"; use <finding_id>=<accepted|rejected|deferred>[:note], for example r1.f2=rejected:"Intentional", or <finding_id>=repeat:<earlier id>`);
        return { finding_id: m[1], status: m[2] as "accepted" | "rejected" | "deferred", note: m[3] ?? "" };
      });
      const { review, unanswered } = await engine.respond(reviewId, responses, { resubmit: Boolean(v.resubmit), artifact: v.artifact ? path.resolve(v.artifact) : undefined });
      if (v.resubmit) {
        const done = await follow(engine, reviewId);
        console.log(renderSummary(done, true));
        process.exitCode = exitCodeFor(done.state);
        return;
      }
      console.log(`${review.id}  ${review.state}${unanswered.length ? `  unanswered blocking: ${unanswered.join(", ")}` : ""}`);
      process.exitCode = exitCodeFor(review.state);
      return;
    }
    case "signoff": {
      if (!v.by) fail("signoff needs --by <your name>");
      const r = engine.signoff(id(), v.by, v.note ?? "");
      console.log(`${r.id}  ${r.state}  signed off by ${r.signoff?.by}`);
      return;
    }
    case "cancel": {
      const r = engine.cancel(id());
      console.log(`${r.id}  ${r.state}`);
      return;
    }
    case "gate": {
      try {
        // Exactly one operation: a decision, --record or --history. A mix could read as a decision.
        const ops = [Boolean(v.history), Boolean(v.record), Boolean(pos[0] || v.target || v["target-sha"] || v.author)].filter(Boolean).length;
        if (ops !== 1 || (v.history && (v.repo || v.pr)) || pos.length > 1 || (v.replay && !v.history)) {
          throw new Error("rb gate takes one of: a review id with the pull request's values, --record with --repo --pr --head, or --history [--replay].");
        }
        if (v.history) {
          const h = engine.gateHistory(Boolean(v.replay));
          if (v.json) console.log(JSON.stringify(h, null, 2));
          else {
            for (const p of h.prs) {
              console.log(`${p.repo} PR ${p.pr}: ${p.outcomes.map((o) => `${o.outcome} at ${o.head.slice(0, 12)}`).join(", ") || "no outcome recorded"}`);
              for (const a of p.answers) console.log(`  ${a.at}  ${a.head.slice(0, 12)}  ${a.answer}  policy ${a.policy}  ${a.review}`);
            }
            console.log(
              `\nUnder the current policy (${h.policy}${v.replay ? ", replayed" : ""}): ${h.counted} pull request(s) with a recorded outcome, ${h.passes} pass(es), ${h.false_passes} false pass(es).`,
            );
            if (!h.complete) console.log(`INCOMPLETE: these outcome lines could not be read, so the counts may be wrong: ${h.damaged.join(", ")}`);
          }
          return;
        }
        if (v.record) {
          engine.gateOutcome(v.repo ?? "", v.pr ?? "", v.head ?? "", v.record as "merged" | "fixed" | "rejected");
          console.log(`Recorded: PR ${v.pr} head ${v.head}: ${v.record}`);
          return;
        }
        const r = engine.gate({ review_id: id(), repo: v.repo ?? "", pr: v.pr ?? "", target: v.target ?? "", target_sha: v["target-sha"] ?? "", head: v.head ?? "", author: v.author ?? "" });
        console.log(v.json ? JSON.stringify(r, null, 2) : renderAnswer(r));
        process.exitCode = gateExit(r);
      } catch (err) {
        console.error(`rb: ${(err as Error).message}`);
        process.exitCode = 2;
      }
      return;
    }
    case "rubrics": {
      for (const r of listRubrics(engine.config.rubric_paths, engine.config.rubric_packs)) {
        const flags = [r.confidential ? "confidential" : null, r.require_signoff ? "sign-off" : null].filter(Boolean).join(", ");
        console.log(`${r.name.padEnd(28)} ${flags ? `[${flags}] ` : ""}${r.purpose.slice(0, 100)}`);
        console.log(`${"".padEnd(28)} ${r.file}`);
      }
      return;
    }
    case "serve": {
      const { startHttp } = await import("./http.js");
      const port = Number(v.port ?? engine.config.http.port);
      const host = v.host ?? engine.config.http.host;
      const { url } = await startHttp(engine, { port, host });
      const inbox = host === "127.0.0.1" || host === "localhost" ? `http://rb.localhost:${new URL(url).port}/inbox (or ${url}inbox)` : `${url}inbox`;
      console.error(`rb: review-bus MCP over HTTP at ${url}mcp, inbox at ${inbox}. Token: ${engine.config.http.token_file}`);
      await new Promise(() => {}); // until Ctrl-C
      return;
    }
    case "pending": {
      const work = engine.pending(v.reviewer?.[0]);
      if (!work.length) console.log("No work waiting for pull reviewers.");
      for (const w of work) {
        console.log(`${w.review_id}  r${w.round}  ${w.reviewer.padEnd(12)}  ${w.status === "claimed" ? `claimed by ${w.claimed_by} at ${w.claimed_at} (claim ${w.claim_id})` : "waiting"}  ${w.rubric}  due ${w.deadline?.slice(0, 16).replace("T", " ") ?? "?"}`);
        console.log(`  ${w.artifact}: ${w.intent}`);
      }
      return;
    }
    case "claim": {
      if (!pos[1]) fail("claim needs <review_id> <reviewer>");
      if (!v.by) fail("claim needs --by <your name>");
      const work = engine.claim(id(), pos[1], { by: v.by, client: "rb" });
      console.log(JSON.stringify(work, null, 2));
      return;
    }
    case "release": {
      if (!pos[1]) fail("release needs <review_id> <reviewer>");
      if (!v["claim-id"]) fail("release needs --claim-id <id> (rb pending shows it): the claim you are giving up");
      const r = engine.release(id(), pos[1], v.by ?? "rb", v["claim-id"]);
      console.log(`${r.id}  ${pos[1]} waits for a new claim`);
      return;
    }
    case "post": {
      if (!pos[1]) fail("post needs <review_id> <reviewer>");
      if (v.token) fail("post takes the token without --token (it would land in shell history): type it when asked, set REVIEW_BUS_CLAIM_TOKEN, or pipe it with --token-stdin");
      if (!v.file === !v.decline) fail("post needs either --file <answer.json> or --decline <reason>");
      const output = v.file ? JSON.parse(readFileSync(path.resolve(v.file), "utf8")) : undefined;
      const token = v["token-stdin"] ? (await readStdin()).trim() : process.env.REVIEW_BUS_CLAIM_TOKEN?.trim() || (await askHidden("Claim token: "));
      if (!token) fail("no claim token given");
      const r = await engine.post(id(), pos[1], token, { output, decline: v.decline, model: v.model ?? null });
      console.log(`${r.id}  ${r.state}  round ${r.rounds.length}`);
      return;
    }
    default:
      fail(`unknown command "${cmd}". Run rb --help.`);
  }
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
