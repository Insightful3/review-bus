import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { copyFile, readFile } from "node:fs/promises";
import path from "node:path";
import { kindOf, toMarkdown } from "./convert.js";
import type { HiddenRule } from "./config.js";
import { NoChangesError, refuseHiddenAsync, snapshotGitAsync } from "./git.js";
import { rulesHash, type Copied } from "./hidden.js";
import { capturePages, type BrowserConfig } from "./pages.js";
import type { ArtifactRef, ReviewRequest, Snapshot } from "./types.js";


/**
 * Copies a document into the round folder, records its SHA-256 and writes the Markdown reviewers
 * read (r<n>/artifact.md). The original file is never modified. copyFrom: where the file really is,
 * when the path given may be a link.
 */
export async function snapshotDocument(sourcePath: string, reviewDir: string, round: number, copyFrom = path.resolve(sourcePath)): Promise<Snapshot> {
  const abs = path.resolve(sourcePath);
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`Artifact not found: ${abs}`);
  const ext = path.extname(abs).toLowerCase();
  const kind = kindOf(ext);
  if (!kind) throw new Error(`Unsupported document type "${ext}". Supported: .md, .markdown, .txt, .docx, .pdf.`);
  const rdir = path.join(reviewDir, `r${round}`);
  mkdirSync(rdir, { recursive: true });
  const file = `r${round}/original${ext}`;
  // Copy first, then hash and convert the copy: the source may be saved again meanwhile, and the
  // hash must describe exactly what reviewers get.
  // Asynchronous: a large file on a slow volume must not hold up the server or the review id.
  await copyFile(copyFrom, path.join(reviewDir, file));
  const sha256 = createHash("sha256").update(await readFile(path.join(reviewDir, file))).digest("hex");
  const converted = await toMarkdown(path.join(reviewDir, file), kind);
  if (!converted.markdown.trim()) throw new Error(`No text could be read from ${abs}.`);
  const markdown_file = `r${round}/artifact.md`;
  writeFileSync(path.join(reviewDir, markdown_file), converted.markdown);
  return { source_path: abs, file, markdown_file, sha256, kind, converter: converted.converter, warnings: converted.warnings };
}

/** Snapshot for one round: a document or a git change, plus rendered pages if any. */
export async function snapshotRound(
  artifact: ArtifactRef | null,
  pages: string[],
  reviewDir: string,
  round: number,
  browser: BrowserConfig,
  related: string[] = [],
  /** hidden_paths from the config, and the rubric's file, which reviewers also read. */
  hidden: { rules: HiddenRule[]; rubric?: string } = { rules: [] },
): Promise<Snapshot> {
  if (!artifact?.path && !artifact?.git && !pages.length) throw new Error("Nothing to review: give a document path, a git change or pages.");
  if (artifact?.path && artifact.git) throw new Error("Give either a document path or a git change, not both.");
  // Before anything is copied: a document, a related one or a rubric must not bring a hidden file in.
  // Links are followed once, here: what is checked is what is copied, wherever a link points later.
  const real = new Map<string, string>();
  for (const f of hidden.rules.length ? [artifact?.path, ...related] : []) if (f && existsSync(f)) real.set(path.resolve(f), realpathSync.native(f));
  const whereItIs = (f: string) => real.get(path.resolve(f)) ?? path.resolve(f);
  const copies: Copied[] = [];
  await refuseHiddenAsync([artifact?.path, ...related, ...real.values(), hidden.rubric].filter((f): f is string => Boolean(f)), hidden.rules);
  mkdirSync(path.join(reviewDir, `r${round}`), { recursive: true });

  let snap: Snapshot;
  if (artifact?.path) {
    snap = await snapshotDocument(artifact.path, reviewDir, round, whereItIs(artifact.path));
    copies.push({ source: whereItIs(artifact.path), copy: path.join(reviewDir, snap.file!) });
  } else if (artifact?.git) {
    try {
      // The worker also writes change.md: the full patch never passes through this thread.
      const { info, sha256 } = await snapshotGitAsync(artifact.git, reviewDir, round, hidden.rules);
      const markdown_file = `r${round}/change.md`;
      snap = { kind: "git", sha256, markdown_file, warnings: [], git: info };
    } catch (err) {
      // Nothing to diff (for example everything is pushed): with pages given, review the pages.
      if (!(err instanceof NoChangesError) || !pages.length) throw err;
      snap = { kind: "pages", sha256: "", markdown_file: null, warnings: [`${err.message} Reviewing the pages only.`] };
    }
  } else {
    snap = { kind: "pages", sha256: "", markdown_file: null, warnings: [] };
  }

  const rules = rulesHash(hidden.rules);
  if (rules) snap.hidden_rules = rules;
  if (hidden.rubric) snap.rubric_file = hidden.rubric;

  if (related.length) {
    const dirRel = `r${round}/related`;
    mkdirSync(path.join(reviewDir, dirRel), { recursive: true });
    const hash = createHash("sha256").update(snap.sha256);
    snap.related = [];
    for (const [i, src] of related.entries()) {
      const abs = path.resolve(src);
      if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`Related document not found: ${abs}`);
      const kind = kindOf(path.extname(abs).toLowerCase());
      if (!kind) throw new Error(`Unsupported related document type: ${abs}. Supported: .md, .markdown, .txt, .docx, .pdf.`);
      const base = `${dirRel}/${String(i + 1).padStart(2, "0")}-${path.basename(abs, path.extname(abs)).replace(/[^a-z0-9]+/gi, "-").slice(0, 40)}`;
      const copy = path.join(reviewDir, `${base}.original${path.extname(abs).toLowerCase()}`);
      await copyFile(whereItIs(src), copy); // hash and convert the same bytes, as for the main document
      copies.push({ source: whereItIs(src), copy });
      const data = await readFile(copy);
      const converted = await toMarkdown(copy, kind);
      const markdown_file = `${base}.md`;
      writeFileSync(path.join(reviewDir, markdown_file), converted.markdown);
      const sha256 = createHash("sha256").update(data).digest("hex");
      hash.update(sha256);
      snap.related.push({ source_path: abs, markdown_file, sha256 });
      for (const w of converted.warnings) snap.warnings.push(`${path.basename(abs)}: ${w}`);
    }
    snap.sha256 = hash.digest("hex");
  }

  // The copies themselves: a hidden file by another name, or one put in a checked file's place meanwhile.
  await refuseHiddenAsync([...real.values()], hidden.rules, copies);

  if (pages.length) {
    const captured = await capturePages(pages, reviewDir, round, browser);
    snap.pages = captured.pages;
    snap.sha256 = createHash("sha256").update(snap.sha256).update(captured.sha256).digest("hex");
    for (const p of captured.pages) {
      if (p.status !== null && p.status >= 400) snap.warnings.push(`${p.url} returned HTTP ${p.status}.`);
      if (p.screenshots.some((s) => s.truncated)) snap.warnings.push(`${p.url} is taller than the screenshot limit; the bottom is cut off.`);
      if (p.blocked_requests?.length) snap.warnings.push(`${p.url} tried to load ${p.blocked_requests.length} resource(s) from private addresses; they were blocked.`);
    }
  }
  return snap;
}

export { promptDiff } from "./change.js";

export function describeArtifact(req: ReviewRequest): string {
  const parts: string[] = [];
  if (req.artifact?.path) parts.push(req.artifact.inline ? `${path.basename(req.artifact.path)} (sent as text)` : req.artifact.path);
  if (req.artifact?.git) {
    const g = req.artifact.git;
    parts.push(`git ${g.repo} (${g.mode}${g.mode === "base" && g.base ? ` vs ${g.base}` : ""}${g.mode === "commit" && g.commit ? ` ${g.commit}` : ""})`);
  }
  if (req.pages.length) parts.push(`${req.pages.length} page(s): ${req.pages.join(", ")}`);
  if (req.related?.length) parts.push(`compared with ${req.related.map((r) => path.basename(r)).join(", ")}`);
  return parts.join(" + ");
}
