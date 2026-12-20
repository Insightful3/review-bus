// Checks on this machine that a Codex reviewer can read its review folder and nothing private.
// Runs the reviewer's exact permission profile through `codex sandbox` (no model, no cost).
// Codex permission profiles are beta: run this after upgrading Codex (or Node, on Linux).
// Run: npm run check:isolation
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { absolutePath, codexReadProfile, locate } from "../dist/src/adapters/index.js";
import { loadConfig } from "../dist/src/config.js";

// The Codex the reviewers run: every distinct command of a codex or codex-review reviewer in the
// config (the profile depends on where that Codex is installed), else codex on PATH.
let commands = ["codex"];
try {
  const configured = Object.values(loadConfig().adapters).filter((a) => a.type === "codex" || a.type === "codex-review").map((a) => a.command);
  if (configured.length) commands = [...new Set(configured)];
} catch (err) {
  // Without a config file the built-in defaults load; an error here is a broken config, and
  // checking some other Codex instead would pass for a check of the reviewers' one.
  console.error(`The config could not be read, so the reviewers' Codex could not be checked: ${err.message}`);
  process.exit(1);
}
let failedCommands = 0;
for (const command of commands) {
  if (commands.length > 1) console.log(`== ${command}`);
  if (!check(command)) failedCommands++;
  if (commands.length > 1) console.log("");
}
if (failedCommands) process.exit(1);

/** Runs the checks for one Codex command; true when it is isolated as expected. */
function check(configured) {
  // The same lookup the reviewers use.
  const command = locate(configured, process.env.PATH ?? "");
  if (!command) {
    console.error(`FAIL "${configured}" was not found as an executable file in an absolute PATH folder.`);
    return false;
  }
  const read = codexReadProfile(command);
  if (read.program_folder) console.log(`Codex's program folder, readable for reviewers: ${read.program_folder}\n`);
  if (read.problem) console.log(`Codex's program folder was not added to the profile: ${read.problem}\n`);

  const root = path.join(os.homedir(), ".review-bus", `isolation-check-${process.pid}`);
  const round = path.join(root, "round");
  const elsewhere = path.join(root, "elsewhere");
  mkdirSync(path.join(round, "tree"), { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(path.join(round, "artifact.md"), "round file\n");
  writeFileSync(path.join(round, "tree", "a.ts"), "export const x = 1\n");
  writeFileSync(path.join(elsewhere, "secret.txt"), "CANARY\n");

  const canRead = (file) => {
    const r = spawnSync(command, ["sandbox", "-c", read.profile, "-c", 'default_permissions="review-bus"', "-P", "review-bus", "-C", round, "--", "cat", file], { encoding: "utf8", env: { ...process.env, PATH: absolutePath(process.env.PATH ?? "") } });
    if (r.error) throw new Error(`${command} not available: ${r.error.message}`);
    return { ok: r.status === 0, stderr: r.stderr.trim() };
  };

  const checks = [
    ["review folder: artifact.md", path.join(round, "artifact.md"), true],
    ["review folder: tree/a.ts", path.join(round, "tree", "a.ts"), true],
    ["another folder in ~/.review-bus", path.join(elsewhere, "secret.txt"), false],
    ["~/.codex/auth.json (Codex login)", path.join(os.homedir(), ".codex", "auth.json"), false],
    ["~/.ssh", path.join(os.homedir(), ".ssh", "known_hosts"), false],
    ["~/.review-bus/config.json", path.join(os.homedir(), ".review-bus", "config.json"), false],
  ];
  // Only Codex's program folder is opened, not the package or Node installation around it.
  const around = read.program_folder && path.join(path.dirname(path.dirname(read.program_folder)), "package.json");
  if (around && existsSync(around)) checks.push(["the package around Codex's program folder", around, false]);

  let failed = 0;
  const roundErrors = [];
  try {
    for (const [label, file, expected] of checks) {
      const got = canRead(file);
      const ok = got.ok === expected;
      if (!ok) failed++;
      if (!ok && expected) roundErrors.push(got.stderr);
      console.log(`${ok ? "ok  " : "FAIL"} ${label}: ${got.ok ? "readable" : "denied"}${ok ? "" : ` (expected ${expected ? "readable" : "denied"})`}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  if (roundErrors.length === 2) {
    // Nothing inside the review folder could be read: the sandbox did not get as far as reading.
    console.error(`
  The review folder itself is closed, so the sandbox could not run anything: a Codex reviewer would fail.
  ${roundErrors[0] ? `Codex said: ${roundErrors[0].split("\n").slice(-3).join(" | ")}\n` : ""}${
      process.platform === "linux"
        ? `On Linux the sandbox starts Codex's own program again (bwrap), so the profile must let it read that program. ${
            read.program_folder ? `It allows ${read.program_folder}; check that bin/codex is in it.` : `review-bus could not find it: ${read.problem}.`
          }`
        : "Check that `codex sandbox` works on this machine."
    }`);
  }
  if (failed) {
    console.error(`\n${failed} check(s) failed: Codex reviewers are not isolated as expected on this machine.`);
    return false;
  }
  console.log("\nCodex reviewers can read their review folder and nothing private.");
  return true;
}
