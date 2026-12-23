// The Codex reviewer's read profile on Linux includes Codex's own program folder, found from the
// configured command. Made-up install layouts in a temp folder; runs on any system.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { absolutePath, CODEX_READ_PROFILE, codexReadProfile, runAdapter, tempStoreHint, type Platform } from "../src/adapters/index.js";

// Real path: the profile names the folder as it really is (macOS keeps temp folders behind a link).
const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "review-bus-codex-path-")));
const linux = (dir: string, arch = "x64"): Platform => ({ platform: "linux", arch, path: dir });

function file(p: string, content: string) {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, content);
  chmodSync(p, 0o755);
}

/** An npm global install as nvm lays it out: bin/codex -> ../lib/node_modules/@openai/codex/bin/codex.js. */
function npmInstall(home: string, nested: boolean, target = "x86_64-unknown-linux-musl", pkg = "@openai/codex-linux-x64") {
  const prefix = path.join(home, ".nvm", "versions", "node", "v24.0.0");
  const modules = path.join(prefix, "lib", "node_modules");
  const codex = path.join(modules, "@openai", "codex");
  file(path.join(codex, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.179.0", type: "module" }));
  file(path.join(codex, "bin", "codex.js"), "#!/usr/bin/env node\n// wrapper\n");
  const platform = nested ? path.join(codex, "node_modules", pkg) : path.join(modules, pkg);
  file(path.join(platform, "package.json"), JSON.stringify({ name: pkg, version: "0.179.0" }));
  const vendor = path.join(platform, "vendor", target);
  file(path.join(vendor, "bin", "codex"), "\x7fELF fake");
  file(path.join(vendor, "codex-resources", "bwrap"), "\x7fELF fake");
  mkdirSync(path.join(prefix, "bin"), { recursive: true });
  symlinkSync(path.join("..", "lib", "node_modules", "@openai", "codex", "bin", "codex.js"), path.join(prefix, "bin", "codex"));
  return { bin: path.join(prefix, "bin"), vendor };
}

test("npm under nvm: the platform package's vendor folder is readable, nested or next to the wrapper's package", () => {
  for (const nested of [true, false]) {
    const home = path.join(tmp, `alex-${nested}`);
    const { bin, vendor } = npmInstall(home, nested);
    const r = codexReadProfile("codex", linux(`/usr/bin${path.delimiter}${bin}`));
    assert.equal(r.problem, null);
    assert.equal(r.program_folder, vendor);
    assert.equal(r.profile, `${CODEX_READ_PROFILE.slice(0, -1)}, ${JSON.stringify(vendor)}="read"}`);
    // Nothing above the vendor folder: the rest of the home folder stays closed.
    assert.doesNotMatch(r.profile, new RegExp(`"${home}"`));
    // A configured path to the command finds the same folder.
    assert.equal(codexReadProfile(path.join(bin, "codex"), linux("")).program_folder, vendor);
  }
  const arm = npmInstall(path.join(tmp, "sam"), true, "aarch64-unknown-linux-musl", "@openai/codex-linux-arm64");
  assert.equal(codexReadProfile("codex", linux(arm.bin, "arm64")).program_folder, arm.vendor);
});

test("a native Codex program: only a folder of Codex's own is opened, never the folder it was dropped in", () => {
  const bundle = path.join(tmp, "bundle", "opt", "codex");
  file(path.join(bundle, "bin", "codex"), "\x7fELF fake");
  mkdirSync(path.join(bundle, "codex-resources"));
  assert.equal(codexReadProfile(path.join(bundle, "bin", "codex"), linux("")).program_folder, bundle);
  const flat = path.join(tmp, "flat", "codex-x86_64");
  file(path.join(flat, "codex"), "\x7fELF fake");
  mkdirSync(path.join(flat, "codex-resources"));
  assert.equal(codexReadProfile(path.join(flat, "codex"), linux("")).program_folder, flat);
  // The release bundle unpacked into the home folder: codex-resources is there, and so is everything else.
  const unpacked = path.join(tmp, "unpacked", "alex");
  file(path.join(unpacked, "bin", "codex"), "\x7fELF fake");
  mkdirSync(path.join(unpacked, "codex-resources"));
  file(path.join(unpacked, ".ssh", "id_ed25519"), "private");
  const u = codexReadProfile(path.join(unpacked, "bin", "codex"), linux(""));
  assert.deepEqual([u.profile, u.program_folder], [CODEX_READ_PROFILE, null]);
  assert.match(u.problem!, /also holds .*\.ssh, so it is not opened/);
  // A private folder or file whose name starts with codex, next to a real bundle, keeps it closed.
  const near = path.join(tmp, "near", "codex");
  file(path.join(near, "codex"), "\x7fELF fake");
  mkdirSync(path.join(near, "codex-resources"));
  assert.equal(codexReadProfile(path.join(near, "codex"), linux("")).program_folder, near);
  file(path.join(near, "codex-backup", "auth.json"), "private");
  assert.match(codexReadProfile(path.join(near, "codex"), linux("")).problem!, /also holds .*codex-backup/);
  rmSync(path.join(near, "codex-backup"), { recursive: true });
  for (const name of ["README.md", "LICENSE", "NOTICE.txt"]) file(path.join(near, name), "x");
  assert.equal(codexReadProfile(path.join(near, "codex"), linux("")).program_folder, near);
  file(path.join(near, "README-private.md"), "private");
  assert.match(codexReadProfile(path.join(near, "codex"), linux("")).problem!, /also holds .*README-private\.md/);
  // A flat bundle with a bin/ of other things keeps it closed too.
  const flatBin = path.join(tmp, "flat-bin", "codex");
  file(path.join(flatBin, "codex"), "\x7fELF fake");
  mkdirSync(path.join(flatBin, "codex-resources"));
  file(path.join(flatBin, "bin", "deploy.sh"), "#!/bin/sh\n");
  assert.match(codexReadProfile(path.join(flatBin, "codex"), linux("")).problem!, /also holds .*bin\/deploy\.sh/);
  // A bin/ shared with other programs counts too.
  file(path.join(bundle, "bin", "other-tool"), "\x7fELF fake");
  assert.match(codexReadProfile(path.join(bundle, "bin", "codex"), linux("")).problem!, /also holds .*other-tool/);
  // Downloaded straight into the home folder, next to private files: nothing is opened.
  const home = path.join(tmp, "home", "alex");
  file(path.join(home, "codex"), "\x7fELF fake");
  file(path.join(home, ".ssh", "id_ed25519"), "private");
  const r = codexReadProfile(path.join(home, "codex"), linux(""));
  assert.deepEqual([r.profile, r.program_folder], [CODEX_READ_PROFILE, null]);
  assert.match(r.problem!, /is not in a folder of Codex's own/);
});

test("a vendor folder that is a link to somewhere else is not opened", () => {
  const { bin, vendor } = npmInstall(path.join(tmp, "linked"), true);
  const elsewhere = path.join(tmp, "linked-home");
  file(path.join(elsewhere, "bin", "codex"), "\x7fELF fake");
  file(path.join(elsewhere, ".ssh", "id_ed25519"), "private");
  rmSync(vendor, { recursive: true });
  symlinkSync(elsewhere, vendor);
  const r = codexReadProfile("codex", linux(bin));
  assert.deepEqual([r.profile, r.program_folder], [CODEX_READ_PROFILE, null]);
  assert.match(r.problem!, /is a link to .*linked-home, so it is not opened/);

  // vendor/ itself linked out of the package.
  const outer = npmInstall(path.join(tmp, "linked-vendor"), true);
  const vendorDir = path.dirname(outer.vendor);
  const away = path.join(tmp, "linked-away");
  file(path.join(away, "x86_64-unknown-linux-musl", "bin", "codex"), "\x7fELF fake");
  file(path.join(away, "x86_64-unknown-linux-musl", "private.txt"), "private");
  rmSync(vendorDir, { recursive: true });
  symlinkSync(away, vendorDir);
  const v = codexReadProfile("codex", linux(outer.bin));
  assert.deepEqual([v.profile, v.program_folder], [CODEX_READ_PROFILE, null]);
  assert.match(v.problem!, /is a link to .*linked-away/);
});

test("a relative command path is never looked up from the current folder", () => {
  const here = process.cwd();
  npmInstall(path.join(tmp, "cwd-install"), true);
  try {
    process.chdir(path.join(tmp, "cwd-install", ".nvm", "versions", "node", "v24.0.0")); // holds bin/codex
    assert.match(codexReadProfile("./bin/codex", linux("")).problem!, /"\.\/bin\/codex" was not found/);
  } finally {
    process.chdir(here);
  }
  // In the config, a relative command is resolved against the config file's folder, for every reviewer type.
  const dir = path.join(tmp, "config-dir");
  file(path.join(dir, "config.json"), JSON.stringify({ adapters: { codex: { type: "codex", command: "./tools/codex" }, agy: { type: "agy", command: "../agy" }, plain: { type: "codex", command: "tools/plain" }, bare: { type: "claude", command: "claude" } } }));
  const config = loadConfig(path.join(dir, "config.json"));
  assert.equal(config.adapters.codex.command, path.join(dir, "tools", "codex"));
  assert.equal(config.adapters.agy.command, path.join(tmp, "agy"));
  assert.equal(config.adapters.plain.command, path.join(dir, "tools", "plain"));
  assert.equal(config.adapters.bare.command, "claude"); // a bare name stays a PATH lookup
});

test("PATH is searched as spawn does: executable files only, relative folders skipped", () => {
  const { bin, vendor } = npmInstall(path.join(tmp, "pathy"), true);
  const decoy = path.join(tmp, "decoy");
  file(path.join(decoy, "codex"), "\x7fELF not executable");
  chmodSync(path.join(decoy, "codex"), 0o644);
  assert.equal(codexReadProfile("codex", linux([decoy, bin].join(path.delimiter))).program_folder, vendor);
  assert.match(codexReadProfile("codex", linux(["relative/bin", "."].join(path.delimiter))).problem!, /not found on PATH/);
});

test("vendor/ inside the wrapper's own package; files that cannot be read or are gone; control characters", () => {
  const pkg = path.join(tmp, "own-vendor", "lib", "node_modules", "@openai", "codex");
  file(path.join(pkg, "package.json"), JSON.stringify({ name: "@openai/codex" }));
  file(path.join(pkg, "bin", "codex.js"), "#!/usr/bin/env node\n");
  file(path.join(pkg, "vendor", "x86_64-unknown-linux-musl", "bin", "codex"), "\x7fELF fake");
  assert.equal(codexReadProfile(path.join(pkg, "bin", "codex.js"), linux("")).program_folder, path.join(pkg, "vendor", "x86_64-unknown-linux-musl"));

  // Execute-only: it can be started but not read (root can read anything, so only as another user).
  const locked = path.join(tmp, "locked", "codex");
  file(locked, "\x7fELF fake");
  chmodSync(locked, 0o111);
  if (process.getuid?.() !== 0) {
    const r = codexReadProfile(locked, linux(""));
    assert.deepEqual([r.profile, r.program_folder], [CODEX_READ_PROFILE, null]);
    assert.match(r.problem!, /could not be inspected \(EACCES\)/);
  }

  const ctl = path.join(tmp, "tab\there");
  const { bin } = npmInstall(ctl, true);
  const c = codexReadProfile("codex", linux(bin));
  assert.deepEqual([c.profile, c.program_folder], [CODEX_READ_PROFILE, null]);
  assert.match(c.problem!, /control characters/);
});

test("not found: the profile stays as on macOS and says why, for the reviewer's error", () => {
  const empty = path.join(tmp, "empty");
  mkdirSync(empty);
  const missing = codexReadProfile("codex", linux(empty));
  assert.deepEqual([missing.profile, missing.program_folder], [CODEX_READ_PROFILE, null]);
  assert.match(missing.problem!, /"codex" was not found on PATH/);

  // A wrapper whose platform package is missing.
  const broken = path.join(tmp, "broken");
  file(path.join(broken, "pkg", "package.json"), "{}");
  file(path.join(broken, "pkg", "bin", "codex.js"), "#!/usr/bin/env node\n");
  const r = codexReadProfile(path.join(broken, "pkg", "bin", "codex.js"), linux(""));
  assert.equal(r.profile, CODEX_READ_PROFILE);
  assert.match(r.problem!, /@openai\/codex-linux-x64, vendor\/x86_64-unknown-linux-musl\/bin\/codex\) was not found next to/);

  assert.match(codexReadProfile("codex", { platform: "linux", arch: "ia32", path: "" }).problem!, /no Codex program is known for linux ia32/);
});

test("macOS and other systems keep the profile as it was; folder names are written as TOML strings", () => {
  const { bin } = npmInstall(path.join(tmp, "mac"), true);
  assert.deepEqual(codexReadProfile("codex", { platform: "darwin", arch: "arm64", path: bin }), { profile: CODEX_READ_PROFILE, program_folder: null, problem: null });
  const odd = path.join(tmp, 'we"ird \\ name');
  const weird = npmInstall(odd, true);
  const vendor = weird.vendor;
  const r = codexReadProfile("codex", linux(weird.bin));
  assert.equal(r.program_folder, vendor);
  assert.ok(r.profile.includes(`${JSON.stringify(vendor)}="read"`));
  assert.ok(r.profile.includes('we\\"ird \\\\ name'));
});

test("Codex gets only the absolute PATH folders: a planted node in the reviewed work cannot start first", async () => {
  // A wrapper like npm's (#!/usr/bin/env node) that reports the PATH it was started with.
  const round = path.join(tmp, "round-node");
  file(path.join(round, "node"), "#!/bin/sh\necho planted > planted.txt\n");
  const wrapper = path.join(tmp, "wrapper-bin", "codex");
  file(wrapper, `#!/usr/bin/env node\nconst fs = require("node:fs");\nconst out = process.argv[process.argv.indexOf("--output-last-message") + 1];\nfs.writeFileSync(out, JSON.stringify({ verdict: "approve", summary: process.env.PATH, findings: [] }));\n`);
  const saved = process.env.PATH;
  process.env.PATH = [".", path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter);
  try {
    const r = await runAdapter({ type: "codex", command: wrapper, args: [], vendor: "openai", model: null, effort: null, timeout_seconds: 20 } as never, { reviewerName: "codex", prompt: "x", cwd: round, outDir: round, model: null, effort: null });
    assert.equal(r.output.summary, [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter));
    assert.equal(existsSync(path.join(round, "planted.txt")), false);
  } finally {
    process.env.PATH = saved;
  }
});

test("a PATH of relative folders only becomes the system folders, never an empty PATH that searches the current folder", async () => {
  assert.equal(absolutePath(["." , "relative"].join(path.delimiter)), ["/usr/local/bin", "/usr/bin", "/bin"].join(path.delimiter));
  assert.equal(absolutePath(""), ["/usr/local/bin", "/usr/bin", "/bin"].join(path.delimiter));
  // The wrapper is given by full path; the planted node in the round folder must not run.
  const round = path.join(tmp, "round-empty");
  file(path.join(round, "node"), "#!/bin/sh\necho planted > planted.txt\n");
  const wrapper = path.join(tmp, "wrapper-sh", "codex");
  file(wrapper, `#!/bin/sh\nout=""; prev=""; for a in "$@"; do [ "$prev" = "--output-last-message" ] && out="$a"; prev="$a"; done\nnode -e 'process.exit(0)' 2>/dev/null\nprintf '{"verdict":"approve","summary":"%s","findings":[]}' "$PATH" > "$out"\n`);
  const saved = process.env.PATH;
  process.env.PATH = [".", "relative"].join(path.delimiter);
  try {
    const r = await runAdapter({ type: "codex", command: wrapper, args: [], vendor: "openai", model: null, effort: null, timeout_seconds: 20 } as never, { reviewerName: "codex", prompt: "x", cwd: round, outDir: round, model: null, effort: null });
    assert.equal(r.output.summary, ["/usr/local/bin", "/usr/bin", "/bin"].join(path.delimiter));
    assert.equal(existsSync(path.join(round, "planted.txt")), false);
  } finally {
    process.env.PATH = saved;
  }
});

test("the reviewer runs the program that was checked: a bare command never resolves through a relative PATH entry", async () => {
  const round = path.join(tmp, "round");
  file(path.join(round, "codex-only-here"), "#!/bin/sh\necho planted\n");
  const saved = process.env.PATH;
  process.env.PATH = [".", "relative"].join(path.delimiter);
  try {
    await assert.rejects(
      runAdapter({ type: "codex", command: "codex-only-here", args: [], vendor: "openai", model: null, effort: null, timeout_seconds: 5 } as never, { reviewerName: "codex", prompt: "x", cwd: round, outDir: round, model: null, effort: null }),
      /"codex-only-here" was not found as an executable file in an absolute PATH folder/,
    );
  } finally {
    process.env.PATH = saved;
  }
});

test("a Codex failure with the reviews under a temp folder says so, on Linux only", () => {
  assert.match(tempStoreHint("/tmp/reviews/rv_1/r1", "linux"), /stored under \/tmp.*storage\.documents/);
  assert.equal(tempStoreHint("/tmp/reviews/rv_1/r1", "darwin"), "");
  assert.equal(tempStoreHint("/srv/reviews/rv_1/r1", "linux"), "");
});
