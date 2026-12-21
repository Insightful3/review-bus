// The change summary reviewers read (r<n>/change.md): changed files, notes, what changed in lock
// files and the diff, with lockfile and binary diffs left out and the diff cut at MAX_DIFF_CHARS.
// Used inside the git worker.
import path from "node:path";
import { countLines, type ChangedFile, type Coverage, type GitInfo } from "./git.js";
import { LOCKFILE, summariseLocks, type LockChange, type LockRecord } from "./lockfiles.js";

/** Largest diff put into the prompt; reviewers read the rest from the tree copy. */
const MAX_DIFF_CHARS = 120_000;

/** A name as git quotes it in a patch ("a/caf\\303\\251"), back to the name itself; other names as they are. */
export function unquoteGit(name: string): string {
  if (!name.startsWith('"') || !name.endsWith('"')) return name;
  const bytes: number[] = [];
  const body = name.slice(1, -1);
  const ESC: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") {
      // By code point: a character outside the basic plane is two UTF-16 units, encoded together.
      const ch = String.fromCodePoint(body.codePointAt(i)!);
      bytes.push(...Buffer.from(ch, "utf8"));
      i += ch.length - 1;
      continue;
    }
    const next = body[++i];
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(i, i + 3), 8));
      i += 2;
    } else bytes.push(ESC[next] ?? next.charCodeAt(0));
  }
  return Buffer.from(bytes).toString("utf8");
}

/** A path for a line of change.md: as it is when plain, else in JSON quotes, so no name can add a line. */
const shown = (p: string) => (/[\p{C}"]|^\s|\s$/u.test(p) ? JSON.stringify(p) : p);
const fileLine = (f: ChangedFile) => `- ${f.status} ${f.old_path !== undefined ? `${shown(f.old_path)} -> ` : ""}${shown(f.path)}${f.submodule ? " (submodule: the code it points to is not in this change)" : ""}`;

/** The file one part of a patch is about. git quotes unusual names; they are shown quoted. */
function headerFile(part: string): { file: string; lock: boolean } {
  const isLock = (n: string) => LOCKFILE.test(n.replace(/"$/, ""));
  // A rename names both files on lines of their own; the first line can be ambiguous (" b/" in a name).
  const [, from, to] = part.split("\n@@ ", 1)[0].match(/\nrename from ([^\n]+)\nrename to ([^\n]+)/) ?? [];
  if (to) return { file: to, lock: isLock(from) || isLock(to) };
  const body = part.split("\n", 1)[0].slice("diff --git ".length);
  const half = (body.length - 1) / 2;
  const [a, b] = [body.slice(0, half), body.slice(half + 1)];
  // Without a rename both halves name the same file, whatever characters are in the name.
  const same = Number.isInteger(half) && body[half] === " " && a.replace(/^("?)a\//, "$1") === b.replace(/^("?)b\//, "$1");
  const names = same ? [b] : (body.match(/^(.+?) ("?b\/.+)$/)?.slice(1) ?? [body]);
  return {
    file: names.at(-1)!.replace(/^("?)b\//, "$1"),
    lock: names.some(isLock),
  };
}

/**
 * The diff text for the prompt: lockfile and binary diffs are left out (reviewers can still read
 * those files in tree/), because they use up the prompt budget without telling a reviewer much.
 * Only a line feed starts a line here: a carriage return inside a changed line must not pass for
 * the start of another file's diff, which would hide what follows it.
 */
export function promptDiff(patch: string): { text: string; omitted: string[]; left_out: Coverage["left_out"]; parts: { file: string; length: number }[]; lock_lines: Map<string, number> } {
  const parts = patch.split(/(?<=\n)(?=diff --git )/);
  const omitted: string[] = [];
  const left_out: Coverage["left_out"] = [];
  const kept: { text: string; file: string }[] = [];
  const lock_lines = new Map<string, number>();
  for (const part of parts) {
    if (!part.startsWith("diff --git ")) {
      kept.push({ text: part, file: "" });
      continue;
    }
    const { file, lock } = headerFile(part);
    const binary = /\nGIT binary patch\n/.test(part) || /\nBinary files [^\n]* differ(\n|$)/.test(part);
    if (lock || binary) {
      omitted.push(file);
      left_out.push({ path: unquoteGit(file), reason: lock ? "lockfile" : "binary" });
      if (lock) {
        const n = countLines(part);
        lock_lines.set(unquoteGit(file), n.insertions + n.deletions);
      }
      continue;
    }
    kept.push({ text: part, file: unquoteGit(file) });
  }
  return { text: kept.map((k) => k.text).join(""), omitted, left_out, parts: kept.map((k) => ({ file: k.file, length: k.text.length })), lock_lines };
}

/**
 * The text of change.md. only_left_out names the files of a change the prompt shows nothing of:
 * every diff was left out and no lock file could be summarised.
 */
export function changeMarkdown(
  info: GitInfo,
  patch: string,
  locks: LockChange[] = [],
): { text: string; only_left_out: string[] | null; coverage: Coverage; locks: LockRecord[] } {
  const files = info.files.map(fileLine).join("\n");
  const { text, omitted, left_out, parts, lock_lines } = promptDiff(patch);
  const lockSummary = summariseLocks(locks);
  // Files whose diff runs past the size limit, wholly or in part.
  const cut: string[] = [];
  let at = 0;
  for (const p of parts) {
    at += p.length;
    if (at > MAX_DIFF_CHARS && p.file) cut.push(p.file);
  }
  const diff = text.length > MAX_DIFF_CHARS ? text.slice(0, MAX_DIFF_CHARS) + "\n[diff truncated: read the changed files under tree/]\n" : text;
  const where = info.mode === "all" ? "the files are in tree/" : "the files are in tree/, their diffs in change.patch next to it";
  const omittedNote = omitted.length ? `Note: lockfile and binary diffs left out of this prompt (${where}): ${omitted.join(", ")}\n` : "";
  const nothingShown = omitted.length > 0 && !text.trim() && !lockSummary.summarised;
  const nothingNote = nothingShown
    ? "Note: NOTHING OF THIS CHANGE IS SHOWN HERE. Every changed file was left out and none is summarised. Read change.patch and the files under tree/ before you give a verdict. If you cannot check the change that way, do not approve it: use the verdict comment and say in summary what you could not check.\n"
    : "";
  return {
    only_left_out: nothingShown ? omitted : null,
    coverage: { left_out, cut },
    locks: lockSummary.records.map((r) => ({ ...r, lines: lock_lines.get(r.path) ?? 0 })),
    text: `Repository: ${path.basename(info.repo_root)}${info.branch ? `, branch ${info.branch}` : ""}
Mode: ${info.mode === "all" ? "all (the whole project at HEAD, every file shown as new)" : info.mode}${info.base_ref ? `, base ${info.base_ref} (${info.base_sha.slice(0, 12)})` : ""}
Changed files (${info.files.length}, +${info.insertions} -${info.deletions}):
${files}
${info.notes.map((n) => `Note: ${n}`).join("\n")}
${omittedNote}${nothingNote}
${lockSummary.text ? `${lockSummary.text}\n` : ""}${diff}`,
  };
}
