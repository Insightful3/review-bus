// server.json (the MCP Registry entry) and package.json must agree: the registry checks the npm
// package's mcpName against the entry's name, and the entry names the npm version it lists.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (f: string) => JSON.parse(readFileSync(path.join(ROOT, f), "utf8"));

test("server.json matches package.json: name, npm package and version", () => {
  const pkg = read("package.json");
  const server = read("server.json");
  assert.equal(server.name, pkg.mcpName);
  assert.match(server.name, /^io\.github\.Insightful3\//);
  assert.ok(server.description.length <= 100, `description is ${server.description.length} characters; the registry allows 100`);
  assert.equal(server.version, pkg.version, "bump server.json with every release");
  assert.deepEqual(
    server.packages.map((p: { registryType: string; identifier: string; version: string; transport: { type: string } }) => [p.registryType, p.identifier, p.version, p.transport.type]),
    [["npm", pkg.name, pkg.version, "stdio"]],
  );
  assert.equal(server.repository.url, pkg.repository.url.replace(/^git\+/, "").replace(/\.git$/, ""));
});
