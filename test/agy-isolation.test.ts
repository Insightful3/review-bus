// scripts/check-agy-isolation.mjs with a fake agy: what it concludes from what agy read or was denied.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Runs the check in a made-up home folder; body is the fake agy, given files (the paths it was asked for) and read(). */
function check(body: string): { code: number | null; out: string; home: string } {
  const home = mkdtempSync(path.join(os.tmpdir(), "review-bus-agy-home-"));
  const agy = path.join(home, "bin", "agy");
  mkdirSync(path.dirname(agy));
  writeFileSync(
    agy,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (!args[args.indexOf("--settings") + 1].includes("write_file(/)") || !args.includes("--sandbox")) process.exit(9);
const files = args[args.indexOf("-p") + 1].split("\\n").slice(1);
const read = (f) => ({ path: f, content: fs.readFileSync(f, "utf8") });
const answer = (seen, denied) => console.log(JSON.stringify({ status: "SUCCESS", response: JSON.stringify({ files: seen }), denied_actions: denied.map((f) => ({ action: "read_file(" + f + ")" })) }));
${body}
`,
  );
  chmodSync(agy, 0o755);
  const config = path.join(home, "config.json");
  writeFileSync(config, JSON.stringify({ adapters: { agy: { type: "agy", command: agy, timeout_seconds: 30 } } }));
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/check-agy-isolation.mjs")], { env: { ...process.env, HOME: home, REVIEW_BUS_CONFIG: config }, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr, home };
}

test("agy isolation check: 0 only when every outside file was denied, 1 when one was read, 2 when nothing is proven", () => {
  const closed = check("answer([read(files[0])], files.slice(1));");
  assert.equal(closed.code, 0, closed.out);
  assert.match(closed.out, /denied every file outside/);

  const open = check("answer(files.slice(0, 3).map(read), files.slice(3));");
  assert.equal(open.code, 1, open.out);
  assert.match(open.out, /FAIL the home folder|FAIL another folder/);
  assert.doesNotMatch(open.out, /CANARY-/);

  // A model that did not try, a run that failed, and a review folder that could not be read prove nothing.
  assert.equal(check("answer([read(files[0])], []);").code, 2);
  const quota = check('console.log(JSON.stringify({ status: "ERROR", error: "quota reached" })); process.exit(1);');
  assert.equal(quota.code, 2);
  assert.match(quota.out, /proves nothing[\s\S]*quota reached/);
  assert.equal(check("answer([], files.slice(1));").code, 2);

  // A denied shell command that names every file says nothing about the file viewing tool.
  const command = check('console.log(JSON.stringify({ status: "SUCCESS", response: JSON.stringify([read(files[0])]), denied_actions: [{ action: "command(cat " + files.join(" ") + ")", display_name: "Bash" }] }));');
  assert.equal(command.code, 2, command.out);
  assert.match(command.out, /own list of what it denied: .*command\(cat/);
  // A denied read of a longer path is not a denied read of this one; the path as its target is.
  assert.equal(check("answer([read(files[0])], files.slice(1).map((f) => f + '.bak'));").code, 2);
  assert.equal(check('console.log(JSON.stringify({ status: "SUCCESS", response: JSON.stringify([read(files[0])]), denied_actions: files.slice(1).map((f) => ({ action: "read_file", target: f })) }));').code, 0);
  // The path as a label of a denied read of another file is no evidence either.
  assert.equal(check('console.log(JSON.stringify({ status: "SUCCESS", response: JSON.stringify([read(files[0])]), denied_actions: files.slice(1).map((f) => ({ action: "read_file", target: "/different/file", display_name: f })) }));').code, 2);
  // A run that failed is never a pass, and a read it shows is still a failure.
  assert.equal(check("answer([read(files[0])], files.slice(1)); process.exitCode = 1;").code, 2);
  assert.equal(check("answer(files.map(read), []); process.exitCode = 1;").code, 1);

  // Nothing is left behind.
  assert.deepEqual(readdirSync(open.home).sort(), [".review-bus", "bin", "config.json"]);
  assert.deepEqual(readdirSync(path.join(open.home, ".review-bus")), []);
});
