// Runs a git snapshot in a worker thread: diffing and copying a large project is synchronous work,
// and on the main thread it would hold up the MCP server, the inbox and the review id.
import { parentPort, workerData } from "node:worker_threads";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { changeMarkdown } from "./change.js";
import { NoChangesError, snapshotGit, type WorkerTask } from "./git.js";
import { refuseHiddenFiles } from "./hidden.js";

function run(work: WorkerTask): unknown {
  if (work.task === "refuse-hidden") {
    refuseHiddenFiles(work.files, work.hidden, work.copies);
    return null;
  }
  const { info, patch, sha256, locks } = snapshotGit(work.spec, work.reviewDir, work.round, work.hidden);
  const change = changeMarkdown(info, patch, locks);
  writeFileSync(path.join(work.reviewDir, `r${work.round}`, "change.md"), change.text);
  if (change.only_left_out) info.only_left_out = change.only_left_out;
  info.coverage = change.coverage;
  info.locks = change.locks;
  return { info, sha256 };
}

try {
  parentPort!.postMessage({ ok: true, result: run(workerData as WorkerTask) });
} catch (err) {
  parentPort!.postMessage({ ok: false, noChanges: err instanceof NoChangesError, message: err instanceof Error ? err.message : String(err) });
}
