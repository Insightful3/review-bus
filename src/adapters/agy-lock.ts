// Locks an Antigravity CLI reviewer to its review folder. agy has no setting that closes everything
// but one folder, so the operating system does it. agy gets its program, the review folder and an empty
// throwaway home folder, writes only in that home folder, and can start no other program.
// macOS: sandbox-exec (the mechanism behind Codex's own macOS sandbox); its sign-in comes from the
// keychain tool. Linux: bwrap, where nothing else exists at all; its sign-in is a copy of agy's own
// file, removed again as soon as agy has read it. Checked with agy 1.6.1 and made-up files.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { absolutePath, locate } from "./codex-path.js";
import { noNewProcesses } from "./seccomp.js";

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
  /** Called when the program starts; returns what to call when it has ended. */
  started?: () => () => void;
}

export interface Decoy {
  text: string;
  /** Called once the sign-in is gone and the text is in its place. */
  placed: () => void;
}

export interface LockOptions {
  platform?: NodeJS.Platform;
  /** false for a program that is not agy (the isolation check's cat). */
  signIn?: boolean;
  /** Linux, for the isolation check: put this text in place of the sign-in instead of removing it. */
  decoy?: Decoy;
}

/** How to start a program (agy) so that it reads only the review folder and the schema file. */
export function lockToFolder(command: string, folder: string, schemaFile: string, opts: LockOptions = {}): Locked {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    throw new Error(
      'review-bus can lock an Antigravity reviewer to its review folder on macOS and Linux only, and without that lock agy can read every file you can. Set "confine": false on this reviewer only where agy itself runs somewhere without private files (a container, or a wrapper as its command).',
    );
  }
  const program = locate(command, absolutePath(process.env.PATH ?? ""));
  if (!program) throw new Error(`agy was not found: ${command}`);
  // Real paths: the macOS sandbox compares them (/var is a link to /private/var).
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "review-bus-locked-")));
  const release = () => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  try {
    mkdirSync(path.join(home, "tmp"));
    const lock = platform === "darwin" ? macLock : linuxLock;
    return { ...lock(realpathSync(program), folder, schemaFile, home, opts), home, release };
  } catch (err) {
    release();
    throw err;
  }
}

function macLock(program: string, folder: string, schemaFile: string, home: string): Omit<Locked, "home" | "release"> {
  // The keychain tool looks for the login keychain in the home folder. The link gives agy nothing:
  // the sandbox judges the folder it points to, which stays closed.
  mkdirSync(path.join(home, "Library"));
  symlinkSync(path.join(os.homedir(), "Library", "Keychains"), path.join(home, "Library", "Keychains"));
  const params = { PROGRAM: program, SCHEMA: realpathSync(schemaFile), ROUND: realpathSync(folder), HOME: home };
  return {
    command: "/usr/bin/sandbox-exec",
    args: ["-p", AGY_SANDBOX, ...Object.entries(params).flatMap(([k, v]) => ["-D", `${k}=${v}`]), program],
    env: { HOME: home, TMPDIR: path.join(home, "tmp") },
  };
}

/** Where Linux distributions keep the bundle of trusted certificates; agy looks for the first name. */
const CERTIFICATES = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/ca-bundle.pem", "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem", "/etc/ssl/cert.pem"];
/** The only settings of the user's environment that the program gets. */
const KEPT_ENV = /^(HOME|TMPDIR|PATH|LC_ALL|https?_proxy|no_proxy|all_proxy)$/i;

/**
 * bwrap starts from an empty file system, so everything the program can open is listed here. There is
 * no /proc (it would show the environment), no shell or other program, and no way to the user's
 * desktop session (/run, D-Bus). The work under review may hold programs of its own: a seccomp filter
 * keeps agy from starting any process at all. The network stays: agy needs it.
 */
function linuxLock(program: string, folder: string, schemaFile: string, home: string, { signIn = true, decoy }: LockOptions): Omit<Locked, "home" | "release"> {
  // Ubuntu's AppArmor rules allow user namespaces to /usr/bin/bwrap by name, so that one comes first.
  const bwrap = existsSync("/usr/bin/bwrap") ? "/usr/bin/bwrap" : locate("bwrap", absolutePath(process.env.PATH ?? ""));
  if (!bwrap) throw new Error("review-bus locks an Antigravity reviewer to its review folder with bwrap, which was not found. Install the bubblewrap package.");
  const certificates = CERTIFICATES.find((f) => existsSync(f));
  if (!certificates) throw new Error(`no certificate bundle was found for agy (${CERTIFICATES.join(", ")})`);
  // The filter is handed over as an open file: sh opens it and becomes bwrap.
  const filter = path.join(home, "tmp", "no-new-processes.bpf");
  writeFileSync(filter, noNewProcesses());
  const session = signIn ? copySignIn(home, { decoy }) : undefined;

  const read = (from: string, to = from) => ["--ro-bind", realpathSync(from), to];
  const round = path.resolve(folder);
  const schema = path.resolve(schemaFile);
  const env: NodeJS.ProcessEnv = { HOME: home, TMPDIR: path.join(home, "tmp"), PATH: "/usr/bin", LC_ALL: "C.UTF-8" };
  return {
    command: "/bin/sh",
    args: [
      ...["-c", 'exec "$@" 3<"$0"', filter, bwrap, "--seccomp", "3"],
      ...["--unshare-all", "--share-net", "--die-with-parent", "--cap-drop", "ALL"],
      ...Object.keys(process.env).filter((k) => !KEPT_ENV.test(k)).flatMap((k) => ["--unsetenv", k]),
      ...["--dev", "/dev"],
      ...libraries(program).flatMap((l) => read(l)),
      ...read(certificates, CERTIFICATES[0]),
      ...["/etc/resolv.conf", "/etc/hosts"].filter((f) => existsSync(f)).flatMap((f) => read(f)),
      ...read(program),
      ...["--bind", home, home],
      ...read(round),
      ...(schema.startsWith(round + path.sep) ? [] : read(schema)),
      ...["--chdir", round, "--", program],
    ],
    env,
    started: session,
  };
}

/** The shared libraries a program needs, as its own loader finds them; none for a static program. */
function libraries(program: string): string[] {
  const r = spawnSync("ldd", [program], { encoding: "utf8", env: { PATH: absolutePath(process.env.PATH ?? ""), LC_ALL: "C" } });
  if (r.error) throw new Error(`ldd could not be run to find agy's libraries: ${r.error.message}`);
  return [...new Set([...r.stdout.matchAll(/(?:=>|^)\s*(\/\S+) \(0x/gm)].map((m) => m[1]))];
}

/** Where agy keeps its sign-in on Linux when it has no desktop keyring; the second, empty file marks a session. */
export const AGY_SIGN_IN = path.join(".gemini", "antigravity-cli", "antigravity-oauth-token-unified");

/** How long agy may still open its sign-in after first reading it, and how long at most. */
const SIGN_IN_GRACE_MS = 3000;
const SIGN_IN_LONGEST_MS = 30_000;

/**
 * Gives agy a copy of its sign-in and takes it away again: agy reads it once at the start and keeps it
 * in memory. agy refuses to open that file for the model, so this is the second barrier, not the first.
 * Returns what to call when agy starts. With a decoy, that text takes the file's place instead, soon
 * after the first read, and decoy.placed says when: only then may the isolation check name the path.
 */
export function copySignIn(home: string, { decoy, graceMs = decoy ? 300 : SIGN_IN_GRACE_MS, longestMs = SIGN_IN_LONGEST_MS }: { decoy?: Decoy; graceMs?: number; longestMs?: number } = {}): () => () => void {
  const source = path.join(os.homedir(), AGY_SIGN_IN);
  if (!existsSync(source)) {
    throw new Error(
      `agy's sign-in was not found (~/${AGY_SIGN_IN}). A locked reviewer cannot use the desktop keyring, only the file agy keeps where it has no keyring: run "agy login" over SSH, or as a user without a desktop session.`,
    );
  }
  const file = path.join(home, AGY_SIGN_IN);
  const both = [file, `${file}-session`];
  mkdirSync(path.dirname(file), { recursive: true });
  copyFileSync(source, file);
  chmodSync(file, 0o600);
  writeFileSync(both[1], "", { mode: 0o600 });
  return () => {
    // An access time older than the change time is updated by the next read, on every file system that
    // keeps access times; where none are kept, the longest wait applies.
    utimesSync(file, 1, new Date());
    const start = Date.now();
    let readAt = 0;
    const timer = setInterval(() => {
      try {
        if (!readAt && existsSync(file) && statSync(file).atimeMs > 1000) readAt = Date.now();
        // From then on in every round: agy writes the file again when it renews its sign-in.
        if ((readAt && Date.now() - readAt > graceMs) || Date.now() - start > longestMs) {
          if (decoy === undefined) for (const f of both) rmSync(f, { force: true });
          else if (readFileSync(file, "utf8") !== decoy.text) {
            writeFileSync(file, decoy.text);
            decoy.placed();
          }
        }
      } catch {
        // The home folder is being removed; the next round or release does the rest.
      }
    }, 100);
    return () => clearInterval(timer);
  };
}
/**
 * Which outside files the lock itself lets through or refuses (in neither set: not proven), tested with
 * /bin/cat so that it does not depend on what a model tried. A refused file is one that cat may not
 * open (macOS) or that does not exist for it while it does exist (Linux). Null when cat could not read the inside file under the same lock: then a refusal
 * could just as well mean that cat never started, and proves nothing.
 */
export function probeLock(
  folder: string,
  schemaFile: string,
  inside: { file: string; text: string },
  outside: string[],
  lockIt: (command: string, folder: string, schemaFile: string) => Locked = (c, f, s) => lockToFolder(c, f, s, { signIn: false }),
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
    const refused = r.stderr.includes(`${file}: Operation not permitted`) || (r.stderr.includes(`${file}: No such file or directory`) && existsSync(file));
    if (r.status !== 0 && refused) found.refused.add(file);
  }
  return found;
}
