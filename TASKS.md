# Task list

Order follows "thinnest slice first, then widen". See `SPEC.md` for details. Released versions are in `CHANGELOG.md`; the next one is planned under v0.3 at the end.

## Slice 1: one document review loop (done)

- [x] Project scaffold: TypeScript, Node 22+, ESM, `@modelcontextprotocol/sdk`, `zod`
- [x] Reviewer output schema in zod, JSON Schema generated into `spec/` (Codex strict rules)
- [x] Config loader (`REVIEW_BUS_CONFIG`, `~/.review-bus/config.json`, cwd)
- [x] Rubric loader from `rubric_paths` (Markdown + front matter), `proposal` rubric
- [x] Document snapshot for Markdown and plain text (copy + SHA-256)
- [x] Reviewer prompt builder
- [x] Adapters: generic command (fake reviewer for tests), Codex (`codex exec`)
- [x] Risk policy: matrix, draft stage, no failure scenario means advisory, cap of 5 blocking
- [x] Storage: `review.json` + `report.md` per review, outside the repo
- [x] MCP tools `review_submit` and `review_result` over stdio
- [x] End-to-end test: MCP client submits a Markdown doc, fake reviewer runs, result comes back
- [x] Codex flags checked against `codex exec --help` (codex-cli 0.172.0); fake `codex` in tests checks them
- [x] One real Codex review of the fixture proposal through the MCP server (about 30 s, 3 blocking, 2 advisory)
- [x] Model and effort (SPEC 8a): config, rubric front matter, stage defaults, per-call override; passed as CLI flags; actual `adapter:model:effort` on findings and in `report.md`
- [x] Reviewer vendor differs from author (SPEC 8a): adapter `vendor`, `author_vendors` from MCP `clientInfo.name` (names checked), `author_vendor` override

## Slice 2: close the loop (done)

- [x] `review_respond` (accepted / rejected with reason / deferred) and resubmit as round n+1, previous round in the prompt
- [x] Round cap of 3, then `escalated`
- [x] `review_status` (live reviewer status), `review_wait`, `review_list`, `review_cancel` (kills reviewers)
- [x] `review_signoff` and `require_signoff` from rubric front matter
- [x] Mark running rounds `failed` after a restart; late results from an old round do not change state
- [x] `report.md` keeps earlier rounds with the author's answers

## Slice 3: widen (done)

- [x] Claude adapter (`claude -p ... --restricted`), fake `claude` in tests; real run with Codex as the author over MCP and Claude reviewing (SPEC 11.3)
- [x] Git snapshots: uncommitted, base, commit; patch + `git archive` copy (nothing written to the author's repo)
- [x] Page review: headless Chrome screenshots (desktop, mobile, tiled), page facts, broken links; images to Codex (`--image`), Claude (Read) and command reviewers
- [x] `webpage` rubric
- [x] DOCX (mammoth) and PDF (pdftotext, else unpdf) to Markdown; fictional DOCX and PDF fixtures from `scripts/make-fixtures.mjs`
- [x] Duplicate finding merge across reviewers (`agreement`): word-based rules for near-identical findings, optional `merge_with` model for the rest, validated, with fallback
- [x] `contract-b2b` rubric: sign-off, not-legal-advice notice, `effort: high`, `confidential: true`
- [x] Per-rubric `allowed_reviewers`
- [x] Client timeouts: waits capped at `max_wait_seconds` (default 50), `review_submit` tells the agent to poll `review_wait`
- [x] Several server processes share storage: rounds record their runner; others leave a live runner's review alone
- [x] Policy: high and critical assumption challenges block (by the matrix); medium and low stay advisory
- [x] `related` documents (for example the accepted proposal for a contract), compared for price, scope and timeline
- [x] Rubrics: `code`, `client-email`, `linkedin-post`, `sop`, `plan`
- [x] CLI `rb`: submit, status, show, list, respond, signoff, cancel
- [x] Tests from SPEC section 11, README, LICENSE

## Later

- [x] Reviewer reads confined to the review folder: Codex permission profile, Claude --restricted; `npm run check:isolation`
- [x] Public pages cannot reach private addresses (blocked; a redirect into one refuses the capture); reviewers stop when their runner dies (watchdog); Codex image viewer confirmed confined
- [ ] Residual: DNS rebinding for page capture; the redirected request is still made before the capture stops
- [x] Decided (25 Nov 2026): agents with terminal access may run `rb signoff`; no extra confirmation.
- [x] Return the review_id before slow page capture (self-review round 2, f10): saved first, snapshot in the background; failures within `snapshot_wait_seconds` are still errors on submit
- [x] Optional `model` for Codex: already supported as `adapters.codex.model`; left unset by the owner's choice (Codex's default model)
- [x] Optional `codex exec review` native pass (SPEC 8): `type: "codex-review"`, scratch repo in the round folder, second pass to findings; checked with real Codex (gpt-6.2-sol, 45 s)
- [x] MCP Tasks, 2025-11-25 form (task-capable submit, respond, wait; tested with the SDK client)
- [x] Claude Code waits for the finished review in one call: progress notifications every 10 s keep the call alive (checked with Claude Code 2.1.316 and a 70 s review)
- [ ] 2026-07-28 Tasks extension, if Claude Code ever needs it over stdio: the v2 SDK 2.4.0 serves 2026-07-28 over HTTP only
- [ ] Resubmit with pages: return before the capture too
- [ ] Hosted multi-user mode (accounts instead of one token), GitHub sync
- [ ] claude.ai web and phone without the desktop app: `rb serve` as a remote connector (a tunnel plus OAuth, since claude.ai connectors cannot send our bearer token)

## v0.2 (25 Nov 2026)

- [x] Pull reviewers (SPEC 8b): `type: "pull"`, `review_pending`/`claim`/`post`/`release`, `rb pending`/`claim`/`post`/`release`, deadlines, `claim_clients`; the last answer finishes the round from any process
- [x] MCP over Streamable HTTP (SPEC 8c): `rb serve`, bearer token file, loopback only unless `allow_remote`, Host and Origin checks
- [x] Web inbox (SPEC 8c): waiting work, decisions, recent reviews, report and screenshots, person reviews with a findings form, release, sign-off; checked in a browser, phone width included
- [x] Rubric packs (SPEC 7a): `rubric_packs`, `pack/rubric`, approvals fall back to the base name, `rb rubrics`, `rb rubric-check`, `review_rubrics`
- [x] `server.ts` starts stdio only as the entry point (rb serve imports it)
- [x] Codex reviewed v0.2 with review-bus itself, 3 rounds (rv_01m89x5tve51aaxs476b8eygjf): 16 blocking findings fixed with tests; escalated at the round cap, a person decides
- [x] Advisories from round 3, fixed with tests: the snapshot wait is capped by the call's budget (f7); the inbox gives a claim back if its page cannot be built (f9); every release names its claim with claimed_at (f10); submodule pointers in codex-review (f12); results and task completions carry the pull-only hint (f13)
- [x] Documents sent as text (SPEC 3): `{name, content}` for the artifact, related documents and resubmits, for chat apps and sandboxes without this machine's disk; README shows the Claude desktop app setup
- [x] Codex review of documents sent as text (rv_01m8ba757d2tnwykkjd7vrft5b): text redacted from REVIEW_BUS_LOG, cleaned up on every failure path, a folder per resubmit, 413 with a reason over HTTP; the Claude desktop app recognised as an Anthropic author
- [x] Second Codex review of documents sent as text (rv_01m8bagnv47m5nqz4tv8npbzwq, 3 rounds, escalated at the cap): crash windows closed (review saved before its text, cleanup retried on every look, dead resubmit attempts pruned), allowlisted log fields, text next to a git change refused. Not changed: text is kept once its review is saved, even if the client never received the id

## v0.3 (26 Nov 2026; 0.3.1 on 27 Nov)

From the first real use of the released 0.2.1 (26 Nov 2026): a document review of a client contract over 3 rounds, and a code review by Claude Code over MCP with Codex reviewing.

- [x] Later rounds block less: from round 2 only critical findings, and high ones that are certain or likely, block (`policy.later_rounds`, default `stricter`). Decided 26 Nov 2026 over the first idea (high or critical, or about changed text), which would not have changed either review. In both reviews, rounds 2 and 3 mostly reacted to the previous round's fixes (a 4-line cart function grew to about 60 lines of exact decimal maths; half the contract's later findings came from earlier fixes)
- [x] Shorter results (about 62,000 to 20,000 characters on the contract): `review_result` for the contract was about 65,000 characters, too long for an agent to read in one call. Return the summary and blocking findings, with advisory findings and full quotes only on request
- [x] `review_wait` in the Claude desktop app's Code tab stopped after 50 s each call: the desktop app relays MCP itself and sends no progress token (client name `local-agent-mode-*`, shared with chat and Cowork). Opt-in `long_wait_clients` instead of a default, since the app's own timeout is unknown
- [x] Resubmit a document sent as text without sending all of it again (`changes` in `review_respond`): accept the changes (find and replace) against the last version, so an agent does not have to retype a long document
- [x] Antigravity CLI (`agy`, Google's successor to Gemini CLI) as an author: a `google` vendor and README setup for `~/.gemini/config/mcp_config.json`
- [x] Codex reviewed v0.3 with review-bus itself, 3 rounds (rv_01m8cqx36p89fpf553xwt9hj8z): 9 blocking findings fixed with tests (edits apply to the frozen version by position, are checked before answers are saved and bound to their round; full includes advisory; old rounds keep the old rule; the agy prompt never goes on the command line); escalated at the cap, a person decides
- [x] Decided (26 Nov 2026), not changed: a resubmit that fails after its answers are saved (a page capture failing, say) keeps the answers (Codex v0.3 r3.f2 asked to drop them). Keeping them is the earlier, tested design: after starting the dev server the author resubmits without answering again, and closing without a resubmit is allowed anyway, with a note on accepted findings that were not re-reviewed
- [x] Antigravity's MCP client name, `antigravity-client` (agy 1.5.18), is in the built-in `author_vendors`; headless agy needs `mcp(review-bus/*)` allowed to call review-bus
- [x] Antigravity CLI as a reviewer: `type: "agy"` (`agy -p`, `--output-format json`, `--json-schema`, `--sandbox`, deny rules in `--settings`), tested with a fake and with agy 1.5.18. Plan mode returned no answer headless, and default mode wrote files without asking, so deny rules hold it read-only. Output arrives when stdout is not a terminal
- [x] `rb submit -` reading the document from stdin

## Next

From reviewing the launch post with the `linkedin-post` rubric (27 Nov 2026; rv_01m8e7zq5nk0k7fn1y3eqs8yfr and rv_01m8e8kxyy6yqm1q0v7v11zq5r, Codex reviewing).

- [x] `linkedin-post` rubric: a post is not documentation. Codex rated true simplifications as high and likely ("3 rounds" without "by default", "fix it or say why not" without deferral). Say in the rubric that leaving out a detail is fine as long as what the post says stays true; a missing detail is low at most
- [x] A new review knows nothing about an earlier one on the same document. The deferral point came back in the second review although the author had rejected it with a reason in the first. Let a submit name an earlier review, so its rejected findings and their reasons go to the reviewer as already decided (design: v0.4 below)
- [x] `changes` in `review_respond` edits the copy review-bus keeps, not the author's file (by design: review-bus never writes to it). The author's file then lacks the change unless the author edits it too, which is easy to miss. Say so in the result ("sent as text; your file is unchanged"), and in the README

From reviewing dependency updates (20 Dec 2026).

- [x] Lock file changes in the prompt: packages updated, added and removed for `composer.lock`, `package-lock.json` and `npm-shrinkwrap.json`, a warning in the prompt and the result when nothing of a change was shown, and a dependency check in the `code` rubric. Reviewed in rv_01maa9cc5vte2w3zk37sjw9ktb and rv_01maa9s417stgq7f9xnsksqq5y (Codex and Antigravity)
- [ ] Summaries for other lock formats (`yarn.lock`, `pnpm-lock.yaml`, `Cargo.lock`, ...), which only get a pointer to `change.patch`

From using review-bus on repositories that hold more than code (21 Dec 2026).

- [x] Keep chosen paths out of what reviewers get (built 23 Dec 2026: `hidden_paths`, `src/hidden.ts`, README, Keep files from reviewers). A git review copies the whole repository into the review folder (`tree/`), so internal papers in a repository are open to every reviewer although no review needs them; the reviewers' locks cannot help, because the papers lie inside the folder they allow.
  - The paths are listed per repository in the user's own config, never by the submitting agent and never read from the repository: `.gitattributes` with `export-ignore` could be edited by the change under review.
  - Which repository it is must not depend on the remote alone: an agent can remove or change `origin`, and the gate's check comes after the reviewers have read everything. An entry applies when any of its marks fits: the remote's identity, the folder (real path, worktrees included) or the first commits of its history. While the config lists any paths, a repository that cannot be told apart from a listed one (no remote, a shallow history) is refused before anything is sent.
  - Left out for every reviewer, pull reviewers and the inbox included: from `tree/`, `change.patch`, `change.md`, the prompt, the lock file summaries, the list of submodules (unchanged ones too) and the scratch repository of `codex-review`, under both paths of a rename. Git can also report a move as a deletion and an addition, so a file whose exact content lies under a listed path before or after the change is left out wherever it turns up. A copy that was edited on the way cannot be recognised: a known limit.
  - A file from such a path is refused as a related document, as a document under review and as a rubric, by its real path too, so that a link or a PDF cannot bring it back in. What an agent sends as text cannot be checked: a known limit.
  - A change that touches such a path says so in the prompt, the result and `report.md` (that something was left out, and where), records it in the round's `coverage`, and is a hard stop of the merge gate that no setting lifts: otherwise a change could hide there.
  - Decided while building: reviewers get only the number, the author sees the configured paths; the config is read before each round, and work copied under older rules is checked again before it is handed out; mode `all` counts every hidden file as left out. The record is `git.hidden`, next to `coverage`. A remote alone cannot name a repository in the config, so one without a remote is told apart by its first commits; only a shallow clone is refused.
  - Tests: `origin` removed or replaced, a second checkout and a worktree, a related PDF and a link to it, an unchanged submodule in the native Codex review, a rename out of a listed path, the same move as a deletion and an addition.
- [ ] `hidden_paths`, narrow gaps left open in 0.8.0 (found by Codex in rv_01maj8m7rp84tbvaak40e2h2rm, round 2; also in the release notes). Wait for real use before fixing them.
  - A waiting round that was made from `changes`: when the original document is hidden before a pull reviewer claims the round, the edited text is still handed out. `hiddenSince` sees one snapshot; `hiddenOrigin`, which looks at the earlier ones, runs only at a resubmit.
  - A rubric folder that is a link: the snapshot records the path with the link in it. If the link is pointed elsewhere and the old folder is hidden while work waits, the old rubric still goes out in the saved prompt. Record where the file really was.
  - A symbolic link in the project with the absolute path of a hidden file stays a link in `tree/`. The locks of Codex, Claude and Antigravity stop it; a local pull reviewer or a `command` reviewer can follow it. Leave out links that lead to a hidden path.
  - `review_result` names the hidden paths (not their contents) to any connected MCP client, so a pull reviewer can ask for them.
  - A letter does not match its own upper case when that takes several characters (some accented Greek, one Armenian): `foldLetter` in `src/hidden.ts` keeps the small letter there, except for the sharp s.
  - A copy of the project with a new history and no matching remote is not recognised when the hidden files were in a submodule and are ordinary files now: `holdsSame` does not look into submodules, so it has too little to compare.
- [x] README, Antigravity on Linux: signing in over SSH is not always enough. Where the same user also has a desktop session, `agy login` can still reach its keyring. Seen to work: signing in with `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR` and `DISPLAY` unset. Not tested whether agy writes the file without that.
- [x] The error for a missing agy sign-in on Linux (`src/adapters/agy-lock.ts`) said only "over SSH": it gives the same command now.

## v0.6 design: merge gate (20 Dec 2026)

Approved by the owner on 20 Dec 2026, as written; nothing is built yet. The owner's proposed answers under "Decisions for the owner" stand. Revised after rv_01maanymj093nkvc8y01v26s0j rounds 1 to 3 (Codex and Antigravity; Antigravity was out of quota in rounds 2 and 3). The problem: agents open pull requests all day, and review-bus already reviews each change, but a person still has to look at every one to decide whether it may merge. Most are small and well reviewed; a few are risky. The gate says which is which, with its reasons, so a person sees only the changes that need one. Its rule: when in doubt, a person.

### What it is, and what it is not

1. **A decision, never a merge.** `rb gate` (and an MCP tool `review_gate`) answers `pass` or `person`, with a score from 0 to 100 and the reason behind every part. review-bus still writes to no repository and calls no GitHub or Bitbucket API. Exit codes: 0 pass (only in enforce mode), 1 person, 2 error, 3 shadow mode (whatever the answer), so a shadow run can never be read as permission to merge.
2. **The whole pull request, as CI sees it.** CI passes the trusted values: `rb gate <review_id> --repo <remote URL> --pr <number> --target <branch> --target-sha <sha> --head <sha> --author <vendor>` (the target commit added while building step 1: the clone's own branch may be stale), where `--author` comes from the pipeline's own record of which agent pushed the head, not from review-bus. The gate computes the merge base of target and head in the local clone and the patch from there to head, and passes only if the review's last round reviewed exactly that: mode `base` against the same target, the same base commit, the same head commit and the same patch hash. Mode `commit` counts only when the pull request is that single commit. A review of uncommitted work, of an older head, of part of the commits or against another target gives `person`. Documents and pages are not gated.
3. **Hard stops before any score.** Any of these gives `person`, whatever the score:
   - the review is not approved: escalated, failed, canceled, changes requested, or awaiting a sign-off;
   - the review stage is `draft` (draft rules block only critical findings), or the rubric is not on the gate's list (default: `code`);
   - the last round had fewer approving reviewers than `gate.min_reviewers` (default 1; the owner's decision of 21 Dec 2026, before that two: with the author's own vendor left out, two meant three subscriptions), or with 2 or more they were not from at least two vendors, or one of them is from the author's vendor, or not every one returned the verdict `approve` (a `comment` or a failed reviewer counts as no). Only headless reviewers from the protected config count; pull reviewers (a person or an agent claiming the work) never count toward this;
   - the author's vendor is unknown, was declared by the author rather than recognised from the MCP client, or differs from the `--author` CI passed (an MCP client name is not proof of authorship; the pipeline's record is);
   - any blocking finding, in any round, was deferred or rejected by the author, or was accepted but closed without a re-review; a person's sign-off is the only thing that clears such a finding. Findings over the per-round blocking cap (`over_limit`) count as blocking here. The check covers every review in the store of the same repository whose reviewed head is a commit of this pull request, with or without `follows`, and the whole `follows` chain of each: a fresh submission cannot leave an earlier blocker behind. A review that cannot be read gives `person`;
   - part of the change was not shown to the reviewers: any left-out file (binary, or a lock file without a complete summary), a diff cut at the prompt limit, or a submodule pointer or `.gitmodules` change (the code it brings in was not reviewed);
   - the lock file summary marks a downgrade, a changed source or checksum at the same version, a package that newly runs code on install or load (an npm install script, Composer autoloaded files or plugin), or a file it could not read; or a lock file changed anything besides versions, sources, checksums and the content hash (an autoload rule, an install script), even next to an ordinary update. For a package whose version changed, its own metadata may change with the new version (its requirements, its description, its autoload paths); only a move between production and development, and newly running code, count there;
   - the change touches a path on the always-person list (by default `.github/`, `bitbucket-pipelines.yml` and other CI and deploy files, migrations, and anything the config adds), or a path rule with risk 100. Renames count on both sides: moving a file out of a protected folder is a change to that folder. Paths come from git's NUL-separated output, never its quoted form, and a path that cannot be decoded gives `person`;
   - a lock file changes a package on the config's list `gate.always_person_packages` (payments, sign-in), matched by every name the package has there (added 21 Dec 2026);
   - the review was made by an older review-bus that does not record what the gate needs (step 0 below).
4. **Four scores, weighted, against a threshold.** Each criterion gives 0 to 100; the gate takes their weighted average and passes when it is at least `gate.threshold` (default 75). Weights are in the config and are normalised.
   - **Review evidence** (default weight 40): 100, minus 20 when the last round's reviewers were from one vendor, minus 10 when there were exactly two from two vendors (three or more: no deduction), minus 15 for each round beyond the first, minus 10 for each advisory finding rated high that was left open (at most 30). Never below 0.
   - **Change scope** (default weight 20): from added plus removed lines, where each package changed in a summarised lock file counts as 10 lines in place of the file's own lines (since 21 Dec 2026: they are generated, and one small update can change hundreds): up to 50 gives 100, up to 200 gives 85, up to 500 gives 60, up to 1,000 gives 35, more gives 10; minus 10 when more than 15 files changed.
   - **Blast radius** (default weight 25): path rules in the config, each with a risk from 0 to 100; built-in defaults are docs and tests 0, any path no rule matches 30, lock files 50 (70 with a major or 0.x minor jump). The score is 100 minus the highest risk of any path the change touches, renames counted on both sides. Risk 100 is a hard stop (step 3), not a low score, so no weighting can pass it.
   - **Author track record** (default weight 15): from earlier closed reviews by the same author (vendor and MCP client) in the same repository, identified by its remote URL, not by the local folder. Only reviews closed before this review started count, so later events cannot change the answer. Score: 100 times the share of those reviews approved without escalation, minus 5 for each blocking finding per round on average; between 0 and 100. With n such reviews, its weight is 15 times n/10 up to n = 10, and with fewer than 10 its score is a neutral 50. The gate records the numbers it used.

   Two worked examples. (a) Two reviewers, one round, 40 lines in `src/`, an author with 4 earlier reviews: evidence 90, scope 100, blast radius 70, track record 50 with weight 6; (90x40 + 100x20 + 70x25 + 50x6) / 91 = 84.1, pass. (b) The same with three rounds, 600 lines and a major update in a lock file: evidence 60, scope 35, blast radius 30; (60x40 + 35x20 + 30x25 + 50x6) / 91 = 45.6, person.
5. **Own criteria are config, not code.** `gate.criteria` can add criteria of the same two kinds the built-in ones use: path rules and size rules, each with a weight. Own criteria never remove a hard stop.
6. **The answer is kept, with its inputs.** Every gate call is recorded in the review: time, repository, target, head, mode, the policy (config section and its hash), the track-record numbers, the answer, the score and the reasons. The result and `report.md` show the last one. Given the same recorded inputs the gate gives the same answer.
7. **Shadow mode first.** With `gate.mode: "shadow"` the gate exits 3 and its answer reads "would pass" or "would ask a person". Every answer is stored with the pull request number CI passed. The owner records what really happened with `rb gate --record --repo <URL> --pr <number> --head <sha> merged|fixed|rejected` ("fixed": it needed changes a person asked for), tied to the gate answer for that head. `rb gate --history` shows shadow answers next to those outcomes, and `rb gate --replay` recomputes recorded inputs under the current policy, so a tuned threshold can be checked against the outcomes already recorded. Enforce mode is a separate, explicit config change.

### Trust: who may write what

The gate trusts the reviews and the config it reads, so enforcement needs them out of the authoring agents' reach. Prerequisites for enforce mode, not for shadow mode:
- review-bus, its review store, its config and any signing key belong to an account the authoring agents cannot write to, and no job that runs code from a pull request (tests, builds, install scripts) runs under that account or can reach those files;
- the gate runs in its own CI job on that machine (a self-hosted runner), whose definition comes from the target branch or the runner's own settings, never from the pull request, and which runs nothing from the pull request; it reads repository, target and head from CI itself. An answer passed on by an agent is never used;
- if the gate cannot run where CI runs, it signs its answer with a key the agents cannot read, bound to repository, target, head, review, policy hash and mode, and CI checks all of them. Until then: shadow mode only.

### Build order

0. (Built 20 Dec 2026, released in 0.6.0.) Record what the gate needs (useful on its own, so released first): the reviewed commit in mode `commit` (today `head_sha` is the checked-out HEAD, a bug), the repository's remote URL, both paths of every rename, per file whether it was left out or cut, the lock file marks and their completeness as data computed before any display limit (including whether anything besides versions, sources, checksums and the content hash changed), how the author's vendor was found, the blocking and over-limit flags on decisions carried by `follows`, changed submodule pointers, and all changed paths from git's NUL-separated output. Older reviews lack them and always get `person`.
1. (Built 20 Dec 2026, released in 0.6.0.) The gate in shadow mode: hard stops, scores, recorded answers, `--record`, `--history` and `--replay`, `rb gate` and `review_gate`. One reviewer by default and no fixed number of pull requests: rv_01mabtz0r6v7mjdm547ema5znq. Before step 2 (21 Dec 2026, from looking at real pull requests): lock files sized by packages, the package list, and `npm run check:agy-isolation` (rv_01mabsj4bkxt02vnk2qn6hrwj3, rv_01mabsvec9d34etg88670k139r, rv_01mabt5yshq7jvgaamsg46ty2f).
2. The owner's pipeline runs it in shadow on every pull request.
3. Enforce mode is switched on when the owner is satisfied with what shadow mode answered: there is no fixed number of pull requests (the owner's decision of 21 Dec 2026; before that 50 with an outcome and 10 passes, which would take years at today's pace). `--history` still shows the outcomes, the passes and the false passes to decide by, per pull request: a pass on any head of a pull request that was then fixed or rejected is a false pass, even when a later head merged. A false pass found after the switch sends the gate back to shadow mode.
4. Enforce mode in the pipeline, once the trust prerequisites hold.

### Decisions for the owner

- **First user:** the owner's agent pipeline, where agents open pull requests that a CI pipeline checks. Proposed: yes.
- **Hard stops:** fixed (proposed); the config can only add to them (always-person paths, risk-100 paths, gated rubrics).
- **Shadow first,** until the owner switches it, and back to shadow after a false pass (step 3 of the build order). Decided: yes, without a minimum number.
- **Trust:** a separate account for review-bus and a self-hosted CI runner (proposed), or signed answers.
- **Default weights and threshold:** 40 / 20 / 25 / 15 and 75, tuned in shadow mode.

### Known limits

- The track record is thin today: about 60 reviews, nearly all by one author. It will matter only once several agents and repositories have history.
- The scores are rules of thumb, not measurements: shadow mode is how they get tested.
- An npm update that also changes a version range in `package.json` always goes to a person: npm copies the ranges into the lock file's entry for the project itself, and that counts as something besides versions, sources and checksums. Open: compare that entry with the `package.json` of the same commit, whose diff the reviewers do see.
- An Antigravity reviewer is locked to its review folder on macOS and Linux (21 Dec 2026: without the lock, agy 1.6.1 read files in the home folder, the temp folder and other reviews). What is left: it can search the web with Google, so a document could try to get text of its own review folder into a search; on Linux it needs agy's sign-in as a file, not in the desktop keyring.
- Reported from Linux (21 Dec 2026, not looked into yet): with the review store under `/tmp`, Codex 0.179.0 fails to start ("failed to load AGENTS.md instructions", permission denied), probably because the read profile closes the temp folders. The default store under the home folder works. The error now says so; it was not tried whether the profile can open such a store.
- With one reviewer (the default) a problem that reviewer misses reaches the score unseen. Shadow mode has to show whether one is enough: `--history --replay` with `min_reviewers` 2 shows what two would have changed.
- The gate trusts the reviewers' work. A problem every reviewer misses still passes; the gate only makes visible how much review a change had, and sends everything uncertain to a person.

### Tests (with fakes)

- Each hard stop gives `person` on an otherwise perfect review: a draft review, a `comment` verdict, no reviewer that counts, a single reviewer or two of one vendor when `min_reviewers` is 2, a declared author vendor, a pull reviewer's approval, an author vendor that differs from CI's, a deferred or rejected blocking finding, an unresolved over-limit finding, a follow-up review whose followed review deferred a blocker, a fresh review of the same pull request submitted without `follows` after a deferred blocker, a submodule update, a workflow file with a non-ASCII name, a binary file next to a text edit, a cut diff, a lock file downgrade beyond the display limit, a lock file autoload change next to a package update, a workflow moved out of `.github/`, a risk-100 path, a review from an older version.
- The two worked examples give 84.1 (pass) and 45.6 (person).
- A clean, small, well-reviewed change passes; score exactly 75 passes, 74.9 does not.
- A pull request of two commits reviewed in mode `commit` for one of them, a review of an older head, and a review against another target give `person`.
- Each criterion moves the way the rules say; weights are normalised; own criteria count but cannot pass a hard stop.
- Track record: fewer than 10 earlier reviews gives a neutral score with a smaller weight; a review that closes after this one started does not count; a moved clone of the same remote keeps the history.
- `--history` counts pull requests, not heads, and a fixed or rejected pull request counts as a false pass even if a later head passed and merged.
- Shadow mode exits 3 whatever the answer; `--record`, `--history` and `--replay` work; the same recorded inputs give the same answer.

## v0.4 design: decisions that stay decided (27 Nov 2026)

Built 27 Nov 2026 (steps 1 to 11), unreleased. Differences from the draft: a repeat of an accepted finding is not softened (the fix did not hold), and only a repeat id the reviewers were never shown adds a note. The problem: an author rejects or defers a finding with a reason, and the same point comes back anyway.

### What happens today

- Within a review, a round sees only the round before it (`buildPrompt` gets one `previous` round). A finding rejected in round 1 is not in round 3's prompt, so it can come back in round 3.
- The prompt asks reviewers not to raise a rejected finding again. Deferred findings are listed with their answer but not protected.
- A new review of the same document starts from nothing. On the launch post, the deferral point was answered in rv_01m8e7zq5nk0k7fn1y3eqs8yfr and raised again as blocking in rv_01m8e8kxyy6yqm1q0v7v11zq5r.
- When a point comes back, the author answers it again, and a blocking slot (5 per round) goes to it instead of to something new.

### Proposal

1. **Every earlier round, not just the last.** (Done 27 Nov 2026, for 0.3.2.) The prompt lists the findings of all earlier rounds that were rejected or deferred, with the author's reason, under "Decided in earlier rounds", plus the last round in full as today. Accepted findings from older rounds are left out: the version under review shows whether they were fixed. Within the budget of step 6 (`HISTORY_LIMITS` in `prompt.ts`).
2. **Deferred comes back only as a reminder (new behaviour).** (Done 27 Nov 2026, in the prompt.) A deferred finding is known and planned for later: the reviewer raises it again only as a reminder, with `failure_scenario` null so it is advisory, unless the author's reason does not hold for this version. In 0.4 the `repeats` mark (step 8) makes a repeated deferred finding advisory without relying on that.
3. **`follows` on submit.** `review_submit` takes `follows: "rv_..."` (CLI: `rb submit --follows rv_...`). Only a closed review can be followed: approved, awaiting sign-off or escalated. A review that is being prepared, in review, waiting for answers, failed or canceled is refused before anything is saved, as are an unknown id and a different kind of artifact (a document following a git change). A different rubric is allowed.
4. **Copied once, at submit.** The carried decisions are copied into the new review when it is submitted (`request.inherited`) and never read from the earlier review again, so later rounds see the same list the submit result announced ("Follows rv_...: 4 earlier decisions passed to the reviewers").
5. **What carries over.** From the followed review: findings answered rejected or deferred, each with its claim, rating, place and reason; accepted findings, as "fixed earlier, check it did not come back"; and the sign-off: a blocking finding still unanswered when a person signed off is carried as decided by that person, with the sign-off note as its reason. Because each review keeps its own copied list, following review B also brings what B inherited from A: no chain is walked at submit, and a missing or deleted earlier review cannot break anything later.
6. **A budget for the history.** Each carried item is cut to 200 characters of claim, 120 of place and 300 of reason; a sign-off note to 300. The whole rendered history (older rounds and carried decisions together) is at most 12,000 characters and 40 items. When it does not fit, the oldest items are dropped first, and the prompt and the result say how many were left out. The last round, shown in full as today, is outside this budget: it is bounded by that round's own findings. An item answered as a repeat (step 9) is stored as its original, so the same decision never takes two places.
7. **How the reviewer is told.** A section "Decided earlier" with the rule from step 2.
8. **Marking a repeat.** The reviewer output gets an optional `repeats` field naming the earlier finding (for example `rv_01m8e7zq.../r1.f3`). A finding marked as a repeat blocks only if it is critical, or high and certain; otherwise it is advisory, shown next to the earlier decision. A valid id is one of the decisions shown in that round's prompt (the last round, older rounds and carried history, after the budget). An id that is not among them is ignored: the finding follows the ordinary rule, and the result notes the bad reference.
9. **Unmarked repeats.** A reviewer can repeat a point in other words and leave `repeats` out; review-bus cannot tell reliably on its own. So the author gets a cheap answer for it: `review_respond` status `repeat` with the earlier finding's id. It counts as rejected, with the earlier reason copied, and needs no new argument. The id must be one of the decisions shown in the round that raised the finding; any other id refuses the whole answer before anything is saved. The result counts marked, model-found and author-reported repeats.
10. **A model call catches unmarked repeats.** After the reviewers finish and before blocking slots are given out, one call to a model (the same kind of call as the existing model merge of duplicate findings) compares the round's blocking candidates with the decisions shown in the prompt. A candidate it matches is treated as marked with `repeats` (step 8). It costs one call per round, and only when there are decisions to compare. If the call fails, the round goes on under the ordinary rule, with a note.
11. **A hint instead of guessing.** No automatic linking. When a new review's document has the same file path or file name as a recent closed review, the submit result adds a note: "rv_... reviewed a file of the same name on <date>; pass follows to carry its decisions." The agent decides.

### Decided (Mitja, 27 Nov 2026)

- Unmarked repeats: a model call catches them (step 10), not only the author's `repeat` answer.
- A sign-off settles the blocking findings still unanswered: the next review carries them as decided (step 5).
- `follows` carries accepted findings too, to check they did not come back (step 5).
- A deferred finding may come back, as an advisory reminder only (step 2).
- Hosted mode later: `follows` must check that the earlier review belongs to the same account.

### Known limits (Codex, rv_01m8efyh9mg1sg3cy49sx0jsr1 round 2)

- A rubric that was confidential only for a while during the earlier review (made confidential after submit, then not again before the follow) is not caught: a review records the rubric's confidentiality at submit, not per round.
- Two reviewers citing the same decision by different ids (a repeat answer's id and its original) count as disagreeing, so the merged finding keeps the ordinary rule. This errs toward blocking.
- From rv_01m8egspzjs5fa96r3q0vsp2bz round 2: the merge model's approval is checked against a config read separate from the one that starts it (remote: the adapter would have to be redefined in between); a rejection or deferral that names an earlier decision leaves that one usable as a repeat target too (both soften, as either decision would); a second process could take over finishing a round while a slow merge or repeat-check call runs, as before 0.4 for the merge.

### Settled while building (Codex, rv_01m8ecp4s3fpedvnpq3py3qxsb round 3)

- A last round with many long findings can still make the prompt large: cut its fields too, or give it its own budget. (Open: the previous round is still shown in full, as before 0.4.)
- `request.inherited` is stored in review.json: copy only what fits the budget (40 items), not everything the earlier review had. (Done: `decisionsOf` copies at most 40.)
- When two reviewers raise the same point and their findings are merged, one marks it as a repeat and the other does not: say which wins (done: the merged finding is a repeat only if every reviewer that raised it marked the same earlier decision).

### Tests (with fakes)

- Round 3's prompt lists findings rejected and deferred in round 1, and the rule covers deferred ones. (Done: `test/prompt.test.ts`, `lifecycle.test.ts`.)
- The repeat check: a fake model marks one candidate as a repeat (advisory) and leaves another (blocks); a failing call leaves the ordinary rule with a note.
- A sign-off with an unanswered blocking finding: the next review carries it as decided by the person; accepted findings are carried as "check it did not come back".
- A review with `follows` gets the earlier decisions; following B brings what B inherited from A; the list does not change when B changes later.
- `follows` is refused for an unknown id and for a review that is preparing, in review, waiting for answers, failed or canceled, and for a different artifact kind, before anything is saved.
- Budget: an oversized claim, place, reason and sign-off note are cut; a history over 12,000 characters or 40 items drops the oldest and reports how many.
- A finding marked `repeats` is advisory unless critical or high and certain. An unknown id, or one dropped by the budget, leaves the finding under the ordinary rule with a note. An unmarked repeat blocks as before, and the author's `repeat` answer closes it with the earlier reason; an author `repeat` with an id not shown in that round is refused and saves nothing.
- A decision answered as a repeat and carried on is stored once, as its original.
- The same-name hint appears for a closed review of the same file and not for an open one.
