// rb check-agy with a fake agy: what it concludes from what agy read or was denied.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AGY_SIGN_IN, copySignIn, lockToFolder, probeLock, type Locked } from "../src/adapters/agy-lock.js";
import { absolutePath, locate } from "../src/adapters/codex-path.js";
import { agyFailure, runAgyProcess } from "../src/adapters/index.js";
import { noNewProcesses } from "../src/adapters/seccomp.js";
import { signInVerdict } from "../src/agy-check.js";
import { runProcess } from "../src/adapters/run.js";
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
  const r = spawnSync(process.execPath, [path.join(ROOT, "dist/src/cli.js"), "check-agy"], { env: { ...process.env, HOME: home, REVIEW_BUS_CONFIG: config }, encoding: "utf8" });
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
  assert.throws(() => lockToFolder("/bin/cat", dir, config, { platform: "win32" }), /on macOS and Linux only[\s\S]*"confine": false/);
  assert.throws(() => lockToFolder("no-such-agy", dir, config), /agy was not found: no-such-agy/);
  // No sign-in file (a made-up empty home folder), or no bwrap: no run either.
  const home = process.env.HOME;
  process.env.HOME = dir;
  try {
    assert.throws(() => lockToFolder("/bin/cat", dir, config, { platform: "linux" }), existsSync("/usr/bin/bwrap") || locate("bwrap", absolutePath(process.env.PATH ?? "")) ? /sign-in was not found/ : /Install the bubblewrap package/);
  } finally {
    process.env.HOME = home;
  }
  assert.equal(readdirSync(dir).join(), "config.json");
});

/** /bin/cat's command line under the lock; its throwaway home is gone already, which cat does not need. */
function lockedCat(round: string, schema: string): string[] {
  const lock = lockToFolder("/bin/cat", round, schema);
  lock.release();
  return [lock.command, ...lock.args];
}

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
      assert.ok(!existsSync(home) && !existsSync(lock.folder), "the throwaway folder is removed");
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

  // Devices: only the few agy needs. The user's own terminals are the ones that matter; a terminal made
  // for this test stands in for them, and it can be opened without the lock.
  assert.equal(cat("/dev/null").ok, true);
  const pty = spawnSync("/usr/bin/script", ["-q", "/dev/null", "/bin/sh", "-c", `t=$(tty); [ -r "$t" ] && echo "readable $t"; "$@" "$t" </dev/null 2>&1`, "sh", ...lockedCat(round, schema)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
  assert.match(pty.stdout, /readable \/dev\/tty/, pty.stderr);
  assert.match(pty.stdout, /\/dev\/tty\S+: Operation not permitted/);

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
  const shell = (script: string) => (): Locked => ({ command: "/bin/sh", args: ["-c", script, "sh"], env: {}, folder: dir, home: dir, release: () => {} });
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
  // A read stays proven when a later lock cannot be made or removed.
  let made = 0;
  const failing = (): Locked => {
    if (++made > 2) throw new Error("no more locks");
    return { ...shell(`${reads}echo secret`)(), release: () => { throw new Error("busy"); } };
  };
  assert.deepEqual([...probeLock(dir, inside, { file: inside, text: "inside" }, [outside, path.join(dir, "c.txt")], failing)!.read], [outside]);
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
  // Node's module default must not stop the watchdog's script (Node 22 has the option, newer ones may not).
  const asModule = "--experimental-default-type=module";
  const env = process.allowedNodeEnvironmentFlags.has("--experimental-default-type") ? { ...process.env, NODE_OPTIONS: asModule } : process.env;
  const runner = spawn(process.execPath, [script], { stdio: "ignore", env });
  const wait = async (done: () => boolean) => {
    for (const until = Date.now() + 15_000; !done() && Date.now() < until; ) await new Promise((r) => setTimeout(r, 100));
  };
  await wait(() => existsSync(path.join(home, "marker")));
  assert.ok(existsSync(path.join(home, "marker")));
  runner.kill("SIGKILL");
  await wait(() => !existsSync(home));
  assert.ok(!existsSync(home));
});

test("a throwaway home the runner could not remove is removed by the watchdog, which then ends", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "review-bus-agy-lock-"));
  const home = path.join(dir, "home");
  mkdirSync(home);
  await runProcess("/usr/bin/true", [], { cwd: dir, stdin: "", timeoutMs: 5000, throwaway: home });
  const watching = () => spawnSync("ps", ["-A", "-o", "args="], { encoding: "utf8", maxBuffer: 50_000_000 }).stdout.includes(home);
  for (const until = Date.now() + 20_000; (existsSync(home) || watching()) && Date.now() < until; ) await new Promise((r) => setTimeout(r, 250));
  assert.deepEqual([existsSync(home), watching()], [false, false]);
});

test("a locked launch: the lock's command and home, --no-server, and the home released on success and failure", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "review-bus-agy-lock-"));
  const file = path.join(dir, "config.json");
  writeFileSync(file, JSON.stringify({ adapters: { agy: { type: "agy", command: "/opt/agy", timeout_seconds: 10 } } }));
  const cfg = loadConfig(file).adapters.agy;
  let released = 0;
  const calls: string[] = [];
  let started: NonNullable<Locked["started"]> = () => {
    calls.push("started");
    return () => void calls.push("ended");
  };
  const launch = (script: string, command?: string) =>
    runAgyProcess(cfg, "read it", file, { model: "m", effort: "low", cwd: dir }, (program, folder, schema) => {
      assert.deepEqual([program, folder, schema], ["/opt/agy", dir, file]);
      return { command: command ?? "/bin/sh", args: ["-c", script, "agy"], env: { HOME: "/throwaway", TMPDIR: "/throwaway/tmp" }, folder: dir, home: path.join(dir, "home"), started: (failed) => started(failed), release: () => void released++ };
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
  assert.deepEqual(calls, ["started", "ended", "started", "ended", "started", "ended"]);
  // The sign-in is copied before the start: a start that fails must remove it too, and run nothing.
  started = () => {
    throw new Error("no times on this file system");
  };
  await assert.rejects(launch(`touch ${path.join(dir, "ran")}`), /no times on this file system/);
  assert.deepEqual([released, existsSync(path.join(dir, "ran"))], [4, false]);
  // A sign-in that cannot be taken back stops agy, with the reason.
  started = (failed) => {
    setTimeout(() => failed(new Error("disk full")), 200);
    return () => {};
  };
  const before = Date.now();
  await assert.rejects(launch("sleep 9"), /agy was stopped, because its sign-in could not be taken back: disk full/);
  assert.ok(Date.now() - before < 8000);
  assert.equal(released, 5);
});

/** Linux with a bwrap that may make its namespaces. CI sets REVIEW_BUS_REQUIRE_BWRAP, so that it cannot skip there unnoticed. */
const bwrapWorks = process.platform === "linux" && (Boolean(process.env.REVIEW_BUS_REQUIRE_BWRAP) || spawnSync("bwrap", ["--unshare-all", "--ro-bind", "/", "/", "/bin/true"]).status === 0);

test("the lock on Linux: only the review folder, the schema and the throwaway home exist; no environment, no other program", { skip: !bwrapWorks }, () => {
  const base = mkdtempSync(path.join(os.tmpdir(), "review-bus-agy-lock-"));
  const round = path.join(base, "round");
  const inside = path.join(round, "tree", "a.txt");
  const outside = path.join(base, "other", "b.txt");
  const schema = path.join(base, "agy.schema.json");
  for (const f of [inside, outside]) mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(inside, "inside");
  writeFileSync(outside, "outside");
  writeFileSync(schema, "{}");
  symlinkSync(outside, path.join(round, "link.txt"));
  process.env.REVIEW_BUS_TEST_SECRET = "SECRET-1177";

  const run = (program: string, args: (home: string) => string[]) => {
    const lock = lockToFolder(program, round, schema, { signIn: false });
    try {
      const r = spawnSync(lock.command, [...lock.args, ...args(lock.home)], { cwd: round, env: { ...process.env, ...lock.env }, encoding: "utf8" });
      return { ok: r.status === 0, out: r.stdout, err: r.stderr };
    } finally {
      lock.release();
      assert.ok(!existsSync(lock.folder));
    }
  };
  const cat = (file: string) => run("/bin/cat", () => [file]);
  assert.deepEqual([cat(inside).out, cat(schema).out, cat(inside).err], ["inside", "{}", ""]);
  for (const file of [outside, path.join(round, "..", "other", "b.txt"), path.join(round, "link.txt"), "/etc/passwd", "/proc/self/environ", "/proc/1/environ", process.execPath]) {
    const r = cat(file);
    assert.deepEqual([r.ok, r.out], [false, ""], file);
    assert.match(r.err, /No such file or directory/, file);
  }
  assert.deepEqual(run("/bin/ls", () => ["/"]).out.trim().split("\n").filter((d) => !["dev", "etc", "lib", "lib64", "tmp", "usr", "bin"].includes(d) && !base.startsWith(`/${d}`)), []);
  assert.equal(run("/bin/ls", () => ["/etc"]).out.split("\n").includes("passwd"), false);

  // The environment: only what the program needs, not the user's own variables.
  const env = run("/usr/bin/env", () => []).out;
  assert.doesNotMatch(env, /SECRET-1177|SSH_|DBUS/);
  assert.match(env, /^HOME=.*review-bus-locked-/m);

  // Writing: the throwaway home stays, the review folder cannot be changed, anything else reaches no real file.
  assert.equal(run("/usr/bin/touch", (home) => [path.join(home, "x")]).ok, true);
  assert.match(run("/usr/bin/touch", () => [path.join(round, "x")]).err, /Read-only file system/);
  run("/usr/bin/touch", () => [path.join(base, "x")]);
  assert.deepEqual([existsSync(path.join(round, "x")), existsSync(path.join(base, "x"))], [false, false]);

  // No other program exists inside, not even a shell.
  for (const program of ["/bin/cat", "/bin/sh", process.execPath]) assert.match(run("/usr/bin/env", () => [program]).err, /No such file or directory/);

  // Nor does one that came with the work under review run: agy can start threads, but no process.
  const own = path.join(round, "tree", "program");
  copyFileSync("/bin/cat", own);
  chmodSync(own, 0o755);
  const node = `
    const { spawnSync } = require("node:child_process");
    const { Worker } = require("node:worker_threads");
    const r = spawnSync(${JSON.stringify(own)}, [${JSON.stringify(inside)}], { encoding: "utf8" });
    new Worker("require('node:worker_threads').parentPort.postMessage('thread')", { eval: true }).on("message", (m) => console.log(m, r.error?.code, JSON.stringify(r.stdout ?? "")));`;
  const started = run(process.execPath, () => ["-e", node]);
  assert.equal(started.out.trim(), 'thread EPERM ""', started.err);
  const shell = run("/bin/sh", () => ["-c", `${own} ${inside}; echo after`]);
  assert.doesNotMatch(shell.out, /inside/);
  assert.match(shell.err, /[Cc]annot fork/);

  // The check's own proof works with this lock too.
  const proof = probeLock(round, schema, { file: inside, text: "inside" }, [outside])!;
  assert.deepEqual([[...proof.read], [...proof.refused]], [[], [outside]]);
});

/** Runs copySignIn for a made-up user; the sign-in, the copy and the locked home are all made up. */
function madeUpSignIn(opts: Parameters<typeof copySignIn>[1]) {
  const user = mkdtempSync(path.join(os.tmpdir(), "review-bus-agy-user-"));
  const source = path.join(user, AGY_SIGN_IN);
  mkdirSync(path.dirname(source), { recursive: true });
  writeFileSync(source, "made-up sign-in", { mode: 0o600 });
  const folder = mkdtempSync(path.join(os.tmpdir(), "review-bus-agy-home-"));
  const locked = path.join(folder, "home");
  const home = process.env.HOME;
  process.env.HOME = user;
  try {
    const { copy, started } = copySignIn(locked, opts);
    const now = () => readFileSync(copy, "utf8");
    /** What a first read does where access times are kept; set by hand, so that no file system's habits matter. */
    const readOnce = () => utimesSync(copy, new Date(), statSync(copy).mtime);
    return { source, folder, locked, copy, started, now, readOnce };
  } finally {
    process.env.HOME = home;
  }
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(done: () => boolean, ms = 5000): Promise<boolean> {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await pause(20);
  return done();
}

test("agy's sign-in on Linux: a copy outside its home folder, emptied after the first read; the original stays", async () => {
  const s = madeUpSignIn({ graceMs: 200, longestMs: 60_000 });
  assert.equal(path.dirname(s.copy), s.folder);
  assert.equal(path.relative(s.locked, s.copy).startsWith(".."), true);
  assert.equal(statSync(s.copy).mode & 0o777, 0o400);
  // At agy's own path only empty files wait: the copy is mounted over the first one.
  for (const f of [AGY_SIGN_IN, `${AGY_SIGN_IN}-session`]) assert.equal(statSync(path.join(s.locked, f)).size, 0);
  const ended = s.started(assert.fail);
  try {
    assert.equal(statSync(s.copy).atimeMs, 1000);
    const inode = statSync(s.copy).ino;
    await pause(400);
    assert.equal(statSync(s.copy).size, 15, "it stays until it was read");
    s.readOnce();
    assert.ok(await until(() => statSync(s.copy).size === 0));
    assert.equal(statSync(s.copy).ino, inode, "the same file, so the mounted one changes");
    assert.equal(readFileSync(s.source, "utf8"), "made-up sign-in");
  } finally {
    ended();
  }
});

test("agy's sign-in: emptied after the longest wait where no access times are kept; nothing runs on after the end", async () => {
  const s = madeUpSignIn({ graceMs: 100, longestMs: 500 });
  const ended = s.started(assert.fail);
  try {
    assert.ok(await until(() => statSync(s.copy).size === 0));
  } finally {
    ended();
  }
  const stopped = madeUpSignIn({ graceMs: 100, longestMs: 200 });
  stopped.started(assert.fail)();
  await pause(500);
  assert.equal(statSync(stopped.copy).size, 15);
});

test("agy's sign-in: a program that swaps its home folder for a link changes nothing outside", async () => {
  const s = madeUpSignIn({ graceMs: 100, longestMs: 300 });
  // What a hijacked agy could do to the folders it may write: point them at the user's real ones.
  rmSync(path.join(s.locked, ".gemini"), { recursive: true });
  symlinkSync(path.dirname(path.dirname(s.source)), path.join(s.locked, ".gemini"));
  const ended = s.started(assert.fail);
  try {
    assert.ok(await until(() => statSync(s.copy).size === 0));
  } finally {
    ended();
  }
  assert.equal(readFileSync(s.source, "utf8"), "made-up sign-in");
});

test("the check on agy's own sign-in: only agy's own record of the refused call counts", () => {
  const file = "/h/token";
  const step = (state: string, at: string, message?: string) =>
    JSON.stringify({ event: "step_update", step_update: { step_type: "tool", tool_name: "read_file", state, tool_info: { parameters: { Path: at }, ...(message ? { error: { message } } : {}) } } });
  const refusal = (at: string) => `permission check failed for read_file "${at}": Permission denied for read_file(${at}). This path holds`;
  const refused = `${step("ACTIVE", file)}\n${step("ERROR", file, refusal(file))}`;
  const answer = JSON.stringify({ event: "result", result: { status: "SUCCESS", response: refusal(file) } });
  assert.deepEqual(signInVerdict(`${refused}\n${answer}`, file, "DECOY-1", true), [true, "denied"]);
  assert.deepEqual(signInVerdict(`${refused}\n"DECOY-1"`, file, "DECOY-1", true), [false, "READABLE"]);
  assert.deepEqual(signInVerdict(`${step("DONE", file)}\n${answer}`, file, "DECOY-1", true), [false, "READABLE"]);
  // Proves nothing: the model's own words, another file's refusal, another error, a call that never ended, no decoy.
  for (const output of [answer, step("ERROR", "/other/notes.txt", refusal("/other/notes.txt")), step("ERROR", file, "no such file"), step("ACTIVE", file), ""]) {
    assert.equal(signInVerdict(`${output}\n${answer}`, file, "DECOY-1", true)[0], false, output);
  }
  assert.equal(signInVerdict(refused, file, "DECOY-1", false)[0], false);
});

test("agy's sign-in: an error while it is taken back is reported, not thrown from the timer", async () => {
  const boom = () => {
    throw new Error("disk full");
  };
  const s = madeUpSignIn({ decoy: { text: "DECOY", placed: boom }, longestMs: 200 });
  const errors: string[] = [];
  const ended = s.started((err) => errors.push(err.message));
  await until(() => errors.length > 0);
  await pause(300);
  ended();
  assert.deepEqual(errors, ["disk full"]);
});

test("agy's sign-in under the Linux lock: readable at its own path, not writable or replaceable, empty after the first read", { skip: !bwrapWorks }, async () => {
  const user = mkdtempSync(path.join(os.tmpdir(), "review-bus-agy-user-"));
  const source = path.join(user, AGY_SIGN_IN);
  const round = path.join(user, "round");
  const schema = path.join(user, "schema.json");
  mkdirSync(path.dirname(source), { recursive: true });
  mkdirSync(round);
  writeFileSync(source, "made-up sign-in");
  writeFileSync(schema, "{}");
  const home = process.env.HOME;
  process.env.HOME = user;
  let lock: Locked;
  try {
    lock = lockToFolder(process.execPath, round, schema);
  } finally {
    process.env.HOME = home;
  }
  const script = `
    const fs = require("node:fs");
    const file = process.env.HOME + "/${AGY_SIGN_IN}";
    const code = (f) => { try { f(); return "done"; } catch (e) { return e.code; } };
    const first = fs.readFileSync(file, "utf8");
    const write = code(() => fs.writeFileSync(file, "changed"));
    fs.writeFileSync(file + ".tmp", "renewed");
    const replace = code(() => fs.renameSync(file + ".tmp", file));
    const remove = code(() => fs.unlinkSync(file));
    const start = Date.now();
    const timer = setInterval(() => {
      const now = fs.readFileSync(file, "utf8");
      if (now === first && Date.now() - start < 15000) return;
      clearInterval(timer);
      console.log(JSON.stringify([first, write, replace, remove, now, Date.now() - start > 2000]));
    }, 100);`;
  const ended = lock.started!(assert.fail);
  try {
    const r = await runProcess(lock.command, [...lock.args, "-e", script], { cwd: round, stdin: "", timeoutMs: 25_000, env: lock.env, throwaway: lock.folder });
    assert.deepEqual(JSON.parse(r.stdout || "null"), ["made-up sign-in", "EACCES", "EBUSY", "EBUSY", "", true], r.stderr);
  } finally {
    ended();
    lock.release();
  }
  assert.equal(readFileSync(source, "utf8"), "made-up sign-in");
});

test("a decoy takes the place of agy's sign-in after the first read, and only then is announced", async () => {
  const placed: string[] = [];
  const s = madeUpSignIn({ decoy: { text: "DECOY", placed: () => placed.push(s.now()) }, longestMs: 60_000 });
  const ended = s.started(assert.fail);
  try {
    await pause(500);
    assert.deepEqual([placed, statSync(s.copy).size], [[], 15]);
    s.readOnce();
    assert.ok(await until(() => placed.length > 0));
    await pause(300);
    assert.deepEqual([placed, s.now()], [["DECOY"], "DECOY"]);
  } finally {
    ended();
  }
});

test("bwrap's own failure is explained; agy's failures are not blamed on it", () => {
  const failed = (stderr: string) => agyFailure({ code: 1, stdout: "", stderr, timedOut: false });
  assert.match(failed("bwrap: setting up uid map: Permission denied"), /exited with code 1: bwrap: setting up uid map.*agy was not started/);
  assert.doesNotMatch(failed("quota reached"), /bwrap/);
});

test("rb check-agy: a mistake on the command line or a look at the help proves nothing (exit 2), it is not a file that was read (1)", () => {
  for (const flag of ["--no-such-flag", "--help"]) assert.equal(spawnSync(process.execPath, [path.join(ROOT, "dist/src/cli.js"), "check-agy", flag], { encoding: "utf8" }).status, 2, flag);
});

test("the seccomp filter: known processors only, every jump stays inside", () => {
  for (const cpu of ["x64", "arm64"]) {
    const f = noNewProcesses(cpu);
    const n = f.length / 8;
    for (let i = 0; i < n; i++) for (const at of [2, 3]) assert.ok(i + 1 + f.readUInt8(i * 8 + at) < n || f.readUInt16LE(i * 8) === 0x06, `${cpu} ${i}`);
    assert.equal(f.readUInt16LE((n - 1) * 8), 0x06);
  }
  assert.throws(() => noNewProcesses("riscv64"), /no filter for this processor \(riscv64\)/);
});
