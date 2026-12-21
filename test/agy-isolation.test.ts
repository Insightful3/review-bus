// scripts/check-agy-isolation.mjs with a fake agy: what it concludes from what agy read or was denied.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { lockToFolder, probeLock, type Locked } from "../src/adapters/agy-lock.js";
import { runAgyProcess } from "../src/adapters/index.js";
import { loadConfig } from "../src/config.js";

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
  writeFileSync(config, JSON.stringify({ adapters: { agy: { type: "agy", command: agy, confine: false, timeout_seconds: 30 } } }));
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

test("agy is locked by default; where review-bus cannot lock it, the reviewer fails instead of running open", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "review-bus-agy-lock-"));
  const config = path.join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ adapters: { agy: { type: "agy", command: "/bin/cat" }, open: { type: "agy", command: "/bin/cat", confine: false } } }));
  const { adapters } = loadConfig(config);
  assert.deepEqual([adapters.agy.confine, adapters.open.confine], [true, false]);
  assert.throws(() => lockToFolder("/bin/cat", dir, config, "linux"), /on macOS only[\s\S]*"confine": false/);
  if (process.platform === "darwin") {
    assert.throws(() => lockToFolder("no-such-agy", dir, config), /agy was not found: no-such-agy/);
  } else {
    await assert.rejects(runAgyProcess(adapters.agy, "x", config, { model: null, effort: null, cwd: dir }), /on macOS only/);
  }
});

test("the lock: reads the review folder and the schema only, writes only its throwaway home, starts nothing else", { skip: process.platform !== "darwin" }, () => {
  const base = mkdtempSync(path.join(os.tmpdir(), "review-bus-agy-lock-"));
  const round = path.join(base, "round");
  const inside = path.join(round, "tree", "a.txt");
  const outside = path.join(base, "other", "b.txt");
  const schema = path.join(base, "agy.schema.json");
  for (const f of [inside, outside]) mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(inside, "inside");
  writeFileSync(outside, "outside");
  writeFileSync(schema, "{}");
  symlinkSync(outside, path.join(round, "link.txt")); // a link in the work under review opens nothing

  const run = (program: string, args: (home: string) => string[]) => {
    const lock = lockToFolder(program, round, schema);
    const home = lock.env.HOME!;
    try {
      const r = spawnSync(lock.command, [...lock.args, ...args(home)], { cwd: round, env: { ...process.env, ...lock.env }, encoding: "utf8" });
      return { ok: r.status === 0, out: r.stdout, err: r.stderr, home };
    } finally {
      lock.release();
      assert.ok(!existsSync(home), "the throwaway home folder is removed");
    }
  };
  const cat = (file: string) => run("/bin/cat", () => [file]);
  assert.deepEqual([cat(inside).out, cat(schema).out], ["inside", "{}"]);
  for (const file of [outside, path.join(round, "..", "other", "b.txt"), path.join(round, "link.txt")]) {
    const r = cat(file);
    assert.deepEqual([r.ok, r.out], [false, ""], file);
    assert.match(r.err, /Operation not permitted/);
  }
  assert.match(run("/bin/ls", () => [path.dirname(outside)]).err, /Operation not permitted/);

  // Writing: the throwaway home only, never the review folder or anything else.
  assert.equal(run("/usr/bin/touch", (home) => [path.join(home, "x")]).ok, true);
  for (const file of [path.join(round, "x"), path.join(base, "x")]) {
    assert.equal(run("/usr/bin/touch", () => [file]).ok, false, file);
    assert.ok(!existsSync(file));
  }
  // Another program cannot be started from inside.
  const other = run("/usr/bin/env", () => ["/bin/cat", inside]);
  assert.deepEqual([other.ok, other.out], [false, ""]);
  assert.match(other.err, /Operation not permitted/);
});

test("the lock's own proof: a cat that never starts, or an error about another file, proves nothing", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "review-bus-agy-lock-"));
  const [inside, outside] = [path.join(dir, "a.txt"), path.join(dir, "b.txt")];
  writeFileSync(inside, "inside");
  const shell = (script: string) => (): Locked => ({ command: "/bin/sh", args: ["-c", script, "sh"], env: {}, home: dir, release: () => {} });
  const proof = (script: string) => probeLock(dir, inside, { file: inside, text: "inside" }, [outside], shell(script));
  assert.equal(proof('echo "$1: Operation not permitted" >&2; exit 1'), null);
  const reads = `[ "$1" = "${inside}" ] && exec cat "$1"; `;
  const seen = (script: string) => {
    const r = proof(reads + script)!;
    return [[...r.read], [...r.refused]];
  };
  assert.deepEqual(seen('echo "sandbox-exec: Operation not permitted" >&2; exit 1'), [[], []]);
  assert.deepEqual(seen('echo "cat: $1: Operation not permitted" >&2; exit 1'), [[], [outside]]);
  assert.deepEqual(seen("echo secret"), [[outside], []]); // read, whatever agy itself reports
  assert.deepEqual(seen("echo part; exit 1"), [[outside], []]);
});

test("the throwaway home of a reviewer is removed when its runner is killed outright", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "review-bus-agy-lock-"));
  const home = path.join(dir, "home");
  mkdirSync(home);
  const script = path.join(dir, "runner.mjs");
  writeFileSync(
    script,
    `import { runProcess } from ${JSON.stringify(path.join(ROOT, "dist/src/adapters/run.js"))};
await runProcess("/bin/sh", ["-c", ${JSON.stringify('echo conversation > "$0/marker"; sleep 60')}, ${JSON.stringify(home)}], { cwd: ${JSON.stringify(dir)}, stdin: "", timeoutMs: 60000, throwaway: ${JSON.stringify(home)} });`,
  );
  const runner = spawn(process.execPath, [script], { stdio: "ignore" });
  const wait = async (done: () => boolean) => {
    for (const until = Date.now() + 15_000; !done() && Date.now() < until; ) await new Promise((r) => setTimeout(r, 100));
  };
  await wait(() => existsSync(path.join(home, "marker")));
  assert.ok(existsSync(path.join(home, "marker")));
  runner.kill("SIGKILL");
  await wait(() => !existsSync(home));
  assert.ok(!existsSync(home));
});

test("a locked launch: the lock's command and home, --no-server, and the home released on success and failure", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "review-bus-agy-lock-"));
  const file = path.join(dir, "config.json");
  writeFileSync(file, JSON.stringify({ adapters: { agy: { type: "agy", command: "/opt/agy", timeout_seconds: 10 } } }));
  const cfg = loadConfig(file).adapters.agy;
  let released = 0;
  const launch = (script: string, command?: string) =>
    runAgyProcess(cfg, "read it", file, { model: "m", effort: "low", cwd: dir }, (program, folder, schema) => {
      assert.deepEqual([program, folder, schema], ["/opt/agy", dir, file]);
      return { command: command ?? "/bin/sh", args: ["-c", script, "agy"], env: { HOME: "/throwaway", TMPDIR: "/throwaway/tmp" }, home: path.join(dir, "home"), release: () => void released++ };
    });
  const r = await launch('echo "$HOME $TMPDIR"; echo "$@"');
  const [env, args] = r.stdout.split("\n");
  assert.equal(env, "/throwaway /throwaway/tmp");
  assert.match(args, /^--no-server -p read it --output-format json /);
  assert.match(args, /--sandbox .*write_file\(\/\).* --model m --effort low$/);
  assert.equal(released, 1);
  assert.equal((await launch("exit 3")).code, 3);
  assert.equal(released, 2);
  await assert.rejects(launch("", path.join(dir, "missing")));
  assert.equal(released, 3);
});
