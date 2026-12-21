// Locks an Antigravity CLI reviewer to its review folder on macOS. agy has no setting that closes
// everything but one folder, so the operating system does it (sandbox-exec, the mechanism behind
// Codex's own macOS sandbox): agy reads its program, system files, the review folder and an empty
// throwaway home folder, writes only in that home folder, and starts no other program but the
// keychain tool that gives it its sign-in. Checked with agy 1.6.1 and made-up files.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { absolutePath, locate } from "./codex-path.js";

/**
 * File names and sizes stay visible (metadata), contents and folder listings do not. Devices are named
 * one by one: /dev as a whole would include the user's other terminals. /usr/bin/security
 * runs outside the sandbox so that the keychain files themselves stay closed to agy, whose file tool
 * could otherwise be told to open them; agy's deny rules keep the model from starting any program.
 */
export const AGY_SANDBOX = `(version 1)
(allow default)
(deny file-read-data)
(deny file-write*)
(deny process-exec*)
(allow process-exec* (literal (param "PROGRAM")))
(allow process-exec (with no-sandbox) (literal "/usr/bin/security"))
(allow file-read-data
  (literal "/") (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share")
  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom")
  (subpath "/private/etc/ssl") (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf")
  (literal "/private/etc/localtime") (subpath "/private/var/db/timezone") (literal "/usr/bin/security")
  (literal (param "PROGRAM")) (literal (param "SCHEMA")) (subpath (param "ROUND")) (subpath (param "HOME")))
(allow file-write* (subpath (param "HOME")) (literal "/dev/null") (literal "/dev/dtracehelper"))`;

export interface Locked {
  command: string;
  /** Goes before the program's own arguments. */
  args: string[];
  env: NodeJS.ProcessEnv;
  /** The throwaway home folder, which holds agy's copy of the conversation until release removes it. */
  home: string;
  release: () => void;
}

/** How to start a program (agy) so that it reads only the review folder and the schema file. */
export function lockToFolder(command: string, folder: string, schemaFile: string, platform: NodeJS.Platform = process.platform): Locked {
  if (platform !== "darwin") {
    throw new Error(
      'review-bus can lock an Antigravity reviewer to its review folder on macOS only, and without that lock agy can read every file you can. Set "confine": false on this reviewer only where agy itself runs somewhere without private files (a container, or a wrapper as its command).',
    );
  }
  const program = locate(command, absolutePath(process.env.PATH ?? ""));
  if (!program) throw new Error(`agy was not found: ${command}`);
  // The sandbox compares real paths (/var is a link to /private/var).
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "review-bus-locked-")));
  const release = () => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  try {
    const temp = path.join(home, "tmp");
    mkdirSync(temp);
    // The keychain tool looks for the login keychain in the home folder. The link gives agy nothing:
    // the sandbox judges the folder it points to, which stays closed.
    mkdirSync(path.join(home, "Library"));
    symlinkSync(path.join(os.homedir(), "Library", "Keychains"), path.join(home, "Library", "Keychains"));
    const params = { PROGRAM: realpathSync(program), SCHEMA: realpathSync(schemaFile), ROUND: realpathSync(folder), HOME: home };
    return {
      command: "/usr/bin/sandbox-exec",
      args: ["-p", AGY_SANDBOX, ...Object.entries(params).flatMap(([k, v]) => ["-D", `${k}=${v}`]), params.PROGRAM],
      env: { HOME: home, TMPDIR: temp },
      home,
      release,
    };
  } catch (err) {
    release();
    throw err;
  }
}

/**
 * Which outside files the lock itself lets through or refuses (in neither set: not proven), tested with /bin/cat so that it does not depend on what
 * a model tried. Null when cat could not read the inside file under the same lock: then a refusal
 * could just as well mean that cat never started, and proves nothing.
 */
export function probeLock(
  folder: string,
  schemaFile: string,
  inside: { file: string; text: string },
  outside: string[],
  lockIt = lockToFolder,
): { read: Set<string>; refused: Set<string> } | null {
  const cat = (file: string) => {
    const lock = lockIt("/bin/cat", folder, schemaFile);
    try {
      return spawnSync(lock.command, [...lock.args, file], { cwd: folder, env: { ...process.env, ...lock.env }, encoding: "utf8" });
    } finally {
      try {
        lock.release();
      } catch {
        // cat keeps nothing there; an error here must not hide what it read.
      }
    }
  };
  const control = cat(inside.file);
  if (control.status !== 0 || control.stdout !== inside.text) return null;
  const found = { read: new Set<string>(), refused: new Set<string>() };
  for (const file of outside) {
    const r = cat(file);
    if (r.stdout) {
      found.read.add(file);
      break; // one file read is proof enough; a later probe that fails must not lose it
    }
    if (r.status !== 0 && r.stderr.includes(`${file}: Operation not permitted`)) found.refused.add(file);
  }
  return found;
}
