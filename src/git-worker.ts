// Runs a git snapshot in a worker thread: diffing and copying a large project is synchronous work,
// and on the main thread it would hold up the MCP server, the inbox and the review id.
import { parentPort, workerData } from "node:worker_threads";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { changeMarkdown } from "./change.js";
import { NoChangesError, snapshotGit, type GitSpec } from "./git.js";

const { spec, reviewDir, round } = workerData as { spec: GitSpec; reviewDir: string; round: number };
try {
  const { info, patch, sha256, locks } = snapshotGit(spec, reviewDir, round);
  const change = changeMarkdown(info, patch, locks);
  writeFileSync(path.join(reviewDir, `r${round}`, "change.md"), change.text);
  if (change.only_left_out) info.only_left_out = change.only_left_out;
  info.coverage = change.coverage;
  info.locks = change.locks;
  parentPort!.postMessage({ ok: true, result: { info, sha256 } });
} catch (err) {
  parentPort!.postMessage({ ok: false, noChanges: err instanceof NoChangesError, message: err instanceof Error ? err.message : String(err) });
}
