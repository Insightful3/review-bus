// What a git round records for the merge gate (v0.6 step 0): names as git stores them, renames,
// submodules, and remote addresses without credentials. Made-up data only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { unquoteGit } from "../src/change.js";
import { parseRaw, plainRemote, splitNul } from "../src/git.js";

const raw = (...fields: (string | Buffer)[]) => Buffer.concat(fields.flatMap((f) => [typeof f === "string" ? Buffer.from(f) : f, Buffer.from([0])]));
const ZERO = "0".repeat(40);

test("raw changes: renames keep both paths, submodules are marked, names are never git's quoted form", () => {
  const files = parseRaw(
    raw(
      `:100644 100644 ${ZERO} ${ZERO} R100`, ".github/workflows/ci\u0161.yml", "moved/ci\u0161.yml",
      `:160000 160000 ${ZERO} ${ZERO} M`, "vendor/sub",
      `:000000 100644 ${ZERO} ${ZERO} A`, "odd\nname \"x\".txt",
      `:100644 100755 ${ZERO} ${ZERO} M`, "run.sh",
    ),
  );
  assert.deepEqual(files.at(-1), { status: "M", path: "run.sh", mode_change: "100644 -> 100755" });
  assert.deepEqual(files.slice(0, -1), [
    { status: "R100", path: "moved/ci\u0161.yml", old_path: ".github/workflows/ci\u0161.yml" },
    { status: "M", path: "vendor/sub", submodule: true },
    { status: "A", path: "odd\nname \"x\".txt" },
  ]);
});

test("a name that is not valid UTF-8 is kept with escapes and marked, never decoded loosely into another name", () => {
  const a = Buffer.from([0x63, 0x61, 0x66, 0xe9]); // "caf" + a Latin-1 byte
  const b = Buffer.from([0x63, 0x61, 0x66, 0xe8]);
  const parts = splitNul(raw(a, b, "fine.txt"));
  assert.deepEqual([...parts.slice(0, 3)], ["caf\\xe9", "caf\\xe8", "fine.txt"]);
  assert.deepEqual([...parts.bad], ["caf\\xe9", "caf\\xe8"]);
  const files = parseRaw(raw(`:100644 100644 ${ZERO} ${ZERO} M`, a, `:100644 100644 ${ZERO} ${ZERO} M`, "fine.txt"));
  assert.deepEqual(files, [{ status: "M", path: "caf\\xe9", undecodable: true }, { status: "M", path: "fine.txt" }]);
});

test("remote addresses lose users, passwords, queries and fragments", () => {
  const cases: [string, string][] = [
    ["https://someone:s3cret@git.example/northwind/site.git", "https://git.example/northwind/site.git"],
    ["https://git.example/northwind/site.git?token=s3cret#frag", "https://git.example/northwind/site.git"],
    ["ssh://alice@git.example:2222/northwind/site.git", "ssh://git.example:2222/northwind/site.git"],
    ["alice@git.example:northwind/site.git", "git.example:northwind/site.git"],
    ["git@git.example:northwind/site.git", "git.example:northwind/site.git"],
    ["/srv/repos/site.git", "/srv/repos/site.git"],
    ["https::https://alice:s3cret@git.example/team/repo.git", "https::https://git.example/team/repo.git"],
    ["https::https://git.example/team/repo.git?sig=s3cret", "https::https://git.example/team/repo.git"],
  ];
  for (const [url, expected] of cases) assert.equal(plainRemote(url), expected, url);
});

test("a leading byte-order mark stays part of a name; quoted names keep characters outside the basic plane", () => {
  const parts = splitNul(raw("\ufeffx.txt", "x.txt"));
  assert.deepEqual([...parts.slice(0, 2)], ["\ufeffx.txt", "x.txt"]);
  assert.equal(parts.bad.size, 0);
  // core.quotePath=false: git quotes only for the double quote and keeps the emoji as it is.
  assert.equal(unquoteGit('"logo \\"\u{1F600}\\".png"'), 'logo "\u{1F600}".png');
  assert.equal(unquoteGit('"caf\\303\\251.png"'), "caf\u00e9.png");
});
