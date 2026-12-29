# Changelog

## 0.8.2 (2026-12-29)

- **Fixed: the merge gate stopped at small findings of an earlier review.** A finding that never blocked, was rejected or deferred, and was carried into a new review by `follows` counted as an open blocking finding, so the change went to a person. Carried decisions now always say whether the finding blocked or was over the limit. For decisions saved without that, the gate looks at the finding in its own review, and still counts it as blocking when it cannot be found.

## 0.8.1 (2026-12-24)

- **Fixed: with `hidden_paths` set, every review with a built-in rubric was refused where Node comes from nvm.** nvm installs itself as a shallow clone, and a globally installed review-bus lies inside it, so review-bus could not tell whether an entry applied to its own built-in rubrics. A shallow clone around those no longer stops a review. For everything else in such a clone nothing changes.
- `rb --version` shows the installed version.
- README: a bare clone cannot be the `folder` of a `hidden_paths` entry; use `first_commits`.

## 0.8.0 (2026-12-23)

- **Keep files from reviewers.** A git review gives reviewers a copy of the whole project. `hidden_paths` in the config lists folders and files, per repository, that no reviewer ever gets: not in the project copy, the patch, the prompt, lock file summaries or submodules, also after a move, in another clone or with a changed remote. Hidden documents, related documents and rubrics are refused, also through links. Reviewers are told how many changed files are missing, the result names the paths, and the merge gate always sends such a change to a person. Where it is unclear whether an entry applies, nothing is sent.
- `rb hidden <folder>` shows what is kept from reviewers in a repository, and paths that match no file.
- Fixed: a round finished before 0.7.1, in which a reviewer asked for changes without naming any, could still be closed as approved by answering the other findings.
- The error for a missing Antigravity sign-in on Linux gives the command that works, and a Codex reviewer that fails on Linux with the reviews stored under a temp folder says what to change.

## 0.7.1 (2026-12-23)

- **Fixed: a review could end as approved although a reviewer asked for changes.** That happened when the reviewer named no finding, because the state follows from the findings (seen once: a valid answer whose summary was random words). Such a reviewer is now asked once more in the same round, within its `timeout_seconds`. If that gives no usable answer either, it counts as failed with the reason, and the review is not approved. The other reviewers' answers stay.
- A person or agent that answers as a pull reviewer cannot send such an answer: it is refused with an explanation, and the claim stays. The web inbox gives the form back with everything that was typed.

## 0.7.0 (2026-12-21)

- **Antigravity reviewers are locked to their review folder on Linux too,** with `bwrap` (the `bubblewrap` package): agy gets its program, the review folder and a throwaway home folder, and nothing else exists for it. It cannot start any other process, not even a program from the project under review. Its sign-in is a copy it cannot change, emptied seconds after agy has read it. Where `bwrap` is missing or blocked, the reviewer still fails and says why.
- `rb check-agy` tests on your machine, with made-up files, whether an Antigravity reviewer can read outside its review folder. It replaces a script that only a clone of the repository had.

## 0.6.1 (2026-12-21)

- **Antigravity reviewers are locked to their review folder on macOS.** Tested with made-up files, agy 1.6.1 could read the home folder, the temp folder and other reviews, so a document under review could have told it to. It now runs under the system's sandbox with a throwaway home folder: it reads the review folder and system files only, and starts no other program but the keychain tool that holds its sign-in. Needs agy 1.6.0 or newer.
- On other systems, where that lock does not exist yet, an `agy` reviewer now fails with an explanation. `"confine": false` on the reviewer runs it as before, for a container or a wrapper of your own.
- `npm run check:agy-isolation` tests the lock itself as well as agy's own answer.
- The MCP Registry entry is published by a GitHub workflow started by hand (`mcp-registry.yml`), signed in by GitHub itself, without a stored token.

## 0.6.0 (2026-12-21)

The merge gate, in shadow mode (TASKS, v0.6 design): `rb gate` and the MCP tool `review_gate` say whether a reviewed pull request may merge without a person, and git reviews record what the gate needs.

- `rb gate <review_id> --repo --pr --target --head --author`: hard stops first (a review that is not of exactly this pull request, no approving reviewer from another vendor than the author's, an open or deferred blocker anywhere in the pull request's reviews, anything reviewers were not shown, lock file risks, CI and deploy paths, and more), then a weighted score against a threshold of 75. Every answer is recorded in the review with the facts it was computed from. Shadow mode (the default) exits 3 whatever the answer; enforce mode exits 0 for pass and 1 for a person.
- `rb gate --record merged|fixed|rejected` notes what happened to a pull request; `rb gate --history [--replay]` compares answers with outcomes and counts passes and false passes under the current settings.
- The `gate` section of the config: mode, threshold, weights, gated rubrics, extra always-person paths, packages that always need a person (`always_person_packages`), path risks and own criteria.
- One approving reviewer from another vendor is enough by default and scores less than two; `gate.min_reviewers` asks for more.
- A changed package in a lock file counts as 10 lines of the change's size, in place of the lock file's own generated lines.

Also in this release:

- Fixed: in mode `commit`, `head_sha` recorded the checked-out HEAD instead of the commit that was reviewed.
- A git round records the repository's remote address (`remote_url`, with any user or password removed), both paths of a rename (`old_path`), changed submodule pointers (`submodule`), which files' diffs were left out of the prompt or cut by its size limit (`coverage`), and a record per changed lock file (`locks`): whether its summary was complete, whether anything besides versions, sources and checksums changed, and how many downgrades, major jumps, new packages, swapped sources and packages that newly run code it had, counted before any display limit.
- The lock file summary marks a package that newly runs code by itself: an npm install script, Composer autoloaded files or a Composer plugin, also on an update.
- The lock file summary lists a version that only changed in writing (`1.0.0+build1` to `1.0.0+build2`, `v1.0.0` to `1.0.0`) instead of leaving it out, and keeps the scope of an npm package whose scope ends in `node_modules`.
- The lock file summary now says when something besides versions, sources and checksums changed in a file next to package updates (an autoload rule, an install script, a move to `packages-dev`), and a file where only the content hash or the formatting changed no longer counts as unexplained.
- Changed files are read from git's NUL-separated output: a name with a line break or other unusual characters is shown in quotes in `change.md` and can no longer add a line to it. Renames show both paths, and submodule pointers say that the code they point to is not in the change.
- Decisions carried by `follows` keep whether their finding was blocking or over the limit.
- A changed file mode (for example made executable) is recorded per file, and on a lock file it is mentioned in the summary as not shown.
- `npm run check:agy-isolation` (in a clone) tests with made-up files whether an Antigravity reviewer can read outside its review folder. The README no longer says that every reviewer is confined to that folder: for Antigravity it is not established.
- README: `npm run check:isolation` needs a clone of this repository; the script is not in the npm package.

## 0.5.2 (2026-12-20)

- Listed in the official MCP Registry as `io.github.Insightful3/review-bus`: `server.json` describes the npm package, and `package.json` names the registry entry in `mcpName`, which the registry checks to confirm the npm package belongs to it.

## 0.5.1 (2026-12-20)

- The Codex reviewer works on Linux when Codex is installed in the home folder (npm under nvm, for example). Codex's sandbox on Linux starts Codex's own program again, and the read-only profile had closed it along with the rest of the home folder, so every reviewer command failed. The profile now also allows reading the folder of Codex's program, found from the reviewer's command (for npm, the platform package's `vendor/<target>` folder), and nothing else of the home folder. A native Codex program opens its folder only when that folder holds nothing but the files of Codex's release bundle. A reviewer that still fails says in its error why the folder could not be found.
- Codex reviewers run the absolute path of the program review-bus looked up, never a bare name that a relative PATH entry (such as `.`) could resolve inside the work under review. A Codex command that is only found that way is now an error: give its full path. Codex also gets a PATH without relative folders, so its npm wrapper cannot start a `node` from the work under review.
- A reviewer command in the config given as a relative path (`tools/codex`, `./codex`) is resolved against the config file's folder for every reviewer type, as the README says. Before, only `command` reviewers were, and others were looked up from the folder review-bus was started in. A bare name (`codex`) is still found on PATH.
- `npm run check:isolation` fails when the config cannot be read, and checks each Codex command the config's reviewers use, with the same profile, shows the folder it allows, checks that the package around it stays closed, and says plainly when the review folder itself cannot be read.

## 0.5.0 (2026-12-20)

Dependency updates can be reviewed. Until now a change that only touched a lock file reached reviewers as one "left out" note, and could come back approved without anyone seeing it.

- For `composer.lock`, `package-lock.json` and `npm-shrinkwrap.json`, the prompt lists the packages updated (old and new version), added and removed, compared from the whole file before and after. Major version jumps, downgrades and packages whose source or checksum changed at the same version are marked. Long lists are cut, with marked entries kept first and the number cut stated. Parts of an address that may be a credential are not printed. Not in mode `all`, where every file is new.
- Other lock file formats, and files that cannot be read, are named as not summarised, with a pointer to `change.patch`.
- When a change has only left-out files and no summary, the prompt says that nothing of it is shown, and the result's notes say that an approval is not a full review.
- `code` rubric: a check for dependencies (breaking changes the code relies on, unexplained new packages, downgrades, a changed source for the same version, a manifest and lock file that disagree). Reviewers have no web access, so put the result of `composer audit` or `npm audit` in the intent.
- Fixed: a carriage return inside a changed line could pass for the start of a lock file's diff and hide the lines after it from the prompt. Lock files in folders with unusual names (non-ASCII) no longer put their raw diff in the prompt.

## 0.4.1 (2026-12-01)

- Two new rubrics. `privacy` checks work that handles personal data (a privacy notice, a records list, a process, a feature plan or a code change) against the GDPR by default: purpose and legal basis, minimisation, retention, special category and criminal data, processors, transfers outside the EEA, rights, a notice that matches practice and has every required item, breach notification, tracking consent. `legal` checks business texts that are not contracts (website and marketing copy, terms, offers, posts) for unintended commitments, claims that cannot be backed up, banned environmental claims, use of clients' names and others' work, consumer rights and their exceptions, and required information; binding terms are left to a contract review. A person signs off. Both carry a not-legal-advice notice.

## 0.4.0 (2026-11-27)

Decisions that stay decided: a point you rejected or deferred does not come back as new, in the next round or the next review. From the launch post's reviews, where the same point came back in a second review.

- `review_submit` takes `follows`, an earlier closed review of the same work (`rb submit --follows`): its rejected, deferred and accepted findings, and blocking findings a person signed off without answering, go to the reviewers under "Decided earlier". A file with the same name as a recent closed review gets a hint to pass it.
- Reviewers mark a finding that repeats an earlier decision (`repeats`, a new field in the reviewer output). A repeat of a rejected, deferred or settled finding blocks only if it is critical, or high and certain; a repeat of an accepted one is not softened.
- With `merge_with`, its model also checks each round's blocking findings for repeats the reviewers did not mark (one call per round, only when there is something to compare).
- `review_respond` takes status `repeat` with `repeat_of` (CLI `r2.f1=repeat:r1.f3`): it counts as rejected, with the earlier reason. With another status, `repeat_of` names the earlier finding the answer supersedes.
- `follows` keeps reviewer approvals: carried decisions remember their rubric, and a reviewer or repeat-check model not approved for it never sees them. The newest decision on a point counts (an accepted recurrence is not hidden behind an older rejection). The web inbox form and Codex's native review can mark repeats too.
- Later rounds see every earlier round's decisions, not only the previous round's: findings rejected, deferred or accepted in round 1 are still in round 3's prompt, under "Decided earlier" (newest first, at most 40 items and 12,000 characters). A deferred finding may come back only as a reminder that does not block.
- After a resubmit with `changes`, the result's notes say the new version was kept as text and that the author's file (named when it was given as a path) does not have the edits.
- `linkedin-post` rubric: a post is not documentation. A detail left out (a default, an exception, an option) is low at most, as long as what the post says stays true.

## 0.3.1 (2026-11-27)

- The Antigravity CLI is recognised as a Google author: it connects as `antigravity-client`, now in the built-in `author_vendors`. The README shows the allow rule headless `agy -p` needs to call review-bus.

## 0.3.0 (2026-11-26)

From the first real use of 0.2.1: a client contract over 3 rounds, and a code review by Claude Code with Codex reviewing.

- From round 2 only critical findings, and high ones that are certain or likely, block; the rest are advisory, and a rubric's `high_blocks_always` applies to round 1 only. Later rounds mostly reacted to the previous round's fixes. `policy.later_rounds: "same"` keeps the old rule; a round keeps the rule it started with.
- Shorter results: `review_result` no longer repeats each finding's long texts in the JSON, and advisory findings are one line each in the Markdown. On the real contract, a result with advisory findings went from about 62,000 to 20,000 characters. `full: true` gives everything, as `report.md` does.
- `review_respond` takes `changes`, edits to the version the last round reviewed (each `find` exactly once, applied by position, all or nothing), instead of the whole text again. For `.md` and `.txt` documents.
- `long_wait_clients`: MCP clients that may wait as long as clients that show progress. The Claude desktop app sends no progress token, so its calls stay under 50 seconds unless it is listed.
- `rb submit -` reads the document from standard input (`--name` sets its file name).
- Antigravity CLI (`agy`, Google's successor to Gemini CLI) as a reviewer: `type: "agy"`, held read-only by deny rules for file writes, shell commands and MCP tools. `google` is a vendor, and the README shows Antigravity as an author too.
- No config file needed: without one, review-bus uses the settings of the example config it ships with (Codex and Claude as reviewers). The quick start is now two commands, `npm install -g review-bus` and `claude mcp add review-bus -s user -- review-bus`.
- README: a shorter introduction, a quick start that says which reviewer you need and how long a review takes, a document example, and how to upgrade.

## 0.2.1 (2026-11-26)

- `rb <command> --help` (or `-h`) shows the help. Before, `rb submit --help` failed with "Unknown option".
- The version the MCP server reports to clients now comes from `package.json`, so it always matches the installed release.

## 0.2.0 (2026-11-26)

First public release.

### Review loop

- An agent submits work with `review_submit` and gets a review id at once. Reviewers run read-only on a frozen snapshot, and the author must answer every blocking finding (accepted, rejected with a reason, or deferred) before the review closes or goes another round.
- After 3 rounds with blocking findings still open, the review is escalated and a person decides with `rb signoff`. Rubrics can require a person's sign-off before any review is approved.
- By default a review goes to a model from a different vendor than the author's: Claude Code's work goes to Codex, and Codex's work to Claude.
- The same finding from several reviewers is merged (optionally by a cheap model), and its agreement is counted.

### What it reviews

- Documents: Markdown, plain text, DOCX and PDF, with up to 3 related documents for comparison (for example the accepted proposal behind a contract).
- Documents sent as text (`{name, content}`), for clients that do not share the server's disk, such as a chat app or a sandboxed agent.
- Git changes: uncommitted work, a branch against its base, one commit, or the whole project.
- Web pages, rendered in headless Chrome at desktop and mobile width, with page facts a screenshot cannot show.
- Codex's native `codex exec review` as an optional reviewer.

### Who can author and review

- MCP over stdio for Claude Code, Codex and the Claude desktop app (chat and Cowork).
- MCP over HTTP with `rb serve`, with a bearer token, loopback only by default.
- Pull reviewers: people and agents in other tools claim waiting work and post their answer, from the web inbox, `rb` or MCP, before a deadline.
- A web inbox to read reports, review as a person and sign off.

### Rubrics

- Eight rubrics as editable Markdown: `proposal`, `contract-b2b`, `client-email`, `linkedin-post`, `plan`, `sop`, `code` and `webpage`.
- Rubric packs for sharing one client's rubrics as a unit, and `rb rubric-check` to check a rubric before it is used.
- Confidential rubrics run only with reviewers approved for them in the config.

### Privacy

- Reviews are stored in `~/.review-bus/reviews`, outside any repo, readable by you only.
- Reviewers read only their review folder: they cannot see your files, other reviews or your logins.

## 0.1.0 (2026-11-25)

Not published. The first working loop: documents, git changes and web pages reviewed by Codex and Claude Code over MCP.
