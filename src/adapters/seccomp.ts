// A seccomp filter (for bwrap --seccomp) under which a program may start threads but no other process:
// not one it finds, not one that came with the work under review, which bwrap would let it run
// (bwrap cannot mount a folder "noexec"). Written by hand, because Node has no library for it.

const LOAD = 0x20; // BPF_LD | BPF_W | BPF_ABS
const EQUAL = 0x15; // BPF_JMP | BPF_JEQ | BPF_K
const AT_LEAST = 0x35; // BPF_JMP | BPF_JGE | BPF_K
const ANY_BIT = 0x45; // BPF_JMP | BPF_JSET | BPF_K
const RETURN = 0x06; // BPF_RET | BPF_K
const ALLOW = 0x7fff0000;
const refuse = (errno: number) => 0x00050000 | errno;
const EPERM = 1;
const ENOSYS = 38;
const CLONE_THREAD = 0x00010000;
/** x86-64's second system call table (x32): the same calls under other numbers. */
const X32 = 0x40000000;

/** AUDIT_ARCH_* and the numbers of the calls that start a process or a program. */
const CALLS: Partial<Record<string, { arch: number; clone: number; clone3: number; refused: number[] }>> = {
  x64: { arch: 0xc000003e, clone: 56, clone3: 435, refused: [57, 58, 322] }, // fork, vfork, execveat
  arm64: { arch: 0xc00000b7, clone: 220, clone3: 435, refused: [281] }, // execveat
};

/**
 * The filter's bytes for this processor. execve stays allowed, because bwrap itself starts the program
 * with it after the filter is on: a program could still turn into another one, but not run one next to
 * itself, which is how every library starts programs.
 */
export function noNewProcesses(cpu: string = process.arch): Buffer {
  const calls = CALLS[cpu];
  if (!calls) throw new Error(`review-bus has no filter for this processor (${cpu}) to keep agy from starting other programs, so it cannot lock an Antigravity reviewer here.`);
  const code: [number, number, number, number][] = [];
  const add = (op: number, k: number, yes = 0, no = 0) => code.push([op, yes, no, k]);
  add(LOAD, 4); // the call's architecture
  add(EQUAL, calls.arch, 1, 0);
  add(RETURN, refuse(EPERM));
  add(LOAD, 0); // the call's number
  if (cpu === "x64") {
    add(AT_LEAST, X32, 0, 1);
    add(RETURN, refuse(EPERM));
  }
  for (const n of calls.refused) {
    add(EQUAL, n, 0, 1);
    add(RETURN, refuse(EPERM));
  }
  // clone3 has its flags in memory, where a filter cannot look: "no such call" makes libraries use clone.
  add(EQUAL, calls.clone3, 0, 1);
  add(RETURN, refuse(ENOSYS));
  add(EQUAL, calls.clone, 1, 0);
  add(RETURN, ALLOW);
  add(LOAD, 16); // clone's flags (the low half of its first argument)
  add(ANY_BIT, CLONE_THREAD, 0, 1);
  add(RETURN, ALLOW);
  add(RETURN, refuse(EPERM));
  const bytes = Buffer.alloc(code.length * 8);
  code.forEach(([op, yes, no, k], i) => {
    bytes.writeUInt16LE(op, i * 8);
    bytes.writeUInt8(yes, i * 8 + 2);
    bytes.writeUInt8(no, i * 8 + 3);
    bytes.writeUInt32LE(k >>> 0, i * 8 + 4);
  });
  return bytes;
}
