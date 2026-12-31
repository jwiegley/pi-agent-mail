// The three ways the extension runs agent-mail: one short command at a time
// (pending), with a deadline and an output cap; the long-lived doorbell, whose
// stdout lines it hands on whole; and a handover read, which prints a delivery
// and commits it only once the extension says it took it. None uses a shell.

import { type ChildProcess, execFile, spawn } from "node:child_process";

import { errnoCode, errorWords, type HandoverHead, parseHandoverHead } from "./contract.ts";

export const RUN_TIMEOUT_MS = 10_000;
export const RUN_MAX_BYTES = 65_536;
export const MAX_LINE = 2_048;
/** How much of what agent-mail wrote to standard error a run keeps: its reason for a refusal. */
export const RUN_MAX_STDERR = 2_048;
const KILL_GRACE_MS = 1_000;

// The environment nix-config's managed MCP stdio transport gives the
// agent-mail server: its platform baseline and the session identity names
// (config/ai/managed-stdio.nix). agent-mail runs here get the same, plus
// PATH to find the program, so they bind the name and mailbox the server binds.
export const PLATFORM_ENVIRONMENT = [
  "HOME",
  "LANG",
  "LC_ALL",
  "LOGNAME",
  "NIX_SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "SHELL",
  "SSL_CERT_FILE",
  "TERM",
  "TMPDIR",
  "USER",
  "XDG_CONFIG_HOME",
] as const;
export const SESSION_ENVIRONMENT = [
  "AGENTDECK_IDENTITY_FILE",
  "AGENTDECK_INSTANCE_ID",
  "AGENTDECK_TITLE",
  "AGENT_MAIL_CONFIG",
  "AGENT_MAIL_NAME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_JOB_DIR",
] as const;

/** The variables of ENV that the managed agent-mail MCP server would see, plus PATH. */
export function sessionEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const name of [...PLATFORM_ENVIRONMENT, ...SESSION_ENVIRONMENT, "PATH"]) {
    const value = env[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

export interface RunResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  /**
   * What agent-mail wrote to standard error, at most RUN_MAX_STDERR bytes: its words for a
   * refusal (a missing channel, a lock's holder, a usage error). They are written for a person
   * at a shell and can repeat a settings value or a path, so they are never shown or logged as
   * they are: parseRefusal reads the kind of refusal from them, and only that is used. Empty
   * for a handover read, whose standard error is not kept.
   */
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  aborted: boolean;
  /**
   * When agent-mail could not be started: the errno code of the failure (ENOENT, EACCES) when it
   * is one of a fixed list, or "unknown". Never the error's message, which names the program's path.
   */
  spawnError: string | null;
}

export interface RunOptions {
  timeoutMs?: number;
  maxBytes?: number;
  env?: NodeJS.ProcessEnv;
  /** Aborting ends the run at once, with anything it started; session_shutdown aborts every run. */
  signal?: AbortSignal;
}

// Each child leads its own process group, so stopping it also stops anything
// it started, and nothing is left holding its stdout open.
function launch(bin: string, args: readonly string[], env: NodeJS.ProcessEnv | undefined, input = false, errors = false): ChildProcess | string {
  try {
    return spawn(bin, [...args], { stdio: [input ? "pipe" : "ignore", "pipe", errors ? "pipe" : "ignore"], env: env ?? process.env, detached: true });
  } catch (error) {
    return spawnCode(error);
  }
}

/** The errno code of a failed start, or "unknown" (see RunResult.spawnError). */
function spawnCode(error: unknown): string {
  return errnoCode(error) ?? "unknown";
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

function terminate(child: ChildProcess): void {
  signalGroup(child, "SIGTERM");
  setTimeout(() => signalGroup(child, "SIGKILL"), KILL_GRACE_MS).unref();
}

/** Run agent-mail once and collect its stdout, and the start of its stderr. Never rejects. */
export function runAgentMail(bin: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? RUN_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? RUN_MAX_BYTES;
  return new Promise((resolve) => {
    const nothing = { code: null, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false };
    if (opts.signal?.aborted) {
      resolve({ ...nothing, aborted: true, spawnError: null });
      return;
    }
    const child = launch(bin, args, opts.env, false, true);
    if (typeof child === "string") {
      resolve({ ...nothing, aborted: false, spawnError: child });
      return;
    }
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    let errorSize = 0;
    let errorMore = false;
    let size = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let spawnError: string | null = null;
    let settled = false;
    const onAbort = () => {
      aborted = true;
      terminate(child);
      finish(null, null);
    };
    const finish = (code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      const stderr = Buffer.concat(errors).toString("utf8") + (errorMore ? "\n[more was written to standard error]" : "");
      resolve({ code, signal, stdout: Buffer.concat(chunks).toString("utf8"), stderr, timedOut, truncated, aborted, spawnError });
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      terminate(child);
      finish(null, null);
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (truncated) return;
      if (size + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - size));
        size = maxBytes;
        truncated = true;
        terminate(child);
        finish(null, null);
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    // Read to the end, so that a talkative child never blocks on a full pipe; keep only the start.
    child.stderr?.on("data", (chunk: Buffer) => {
      // More than is kept is marked at the end, so that what was written never reads as nothing.
      if (chunk.length > RUN_MAX_STDERR - errorSize) errorMore = true;
      if (errorSize >= RUN_MAX_STDERR) return;
      const kept = chunk.subarray(0, RUN_MAX_STDERR - errorSize);
      errors.push(kept);
      errorSize += kept.length;
    });
    child.on("error", (error) => {
      spawnError = spawnCode(error);
      if (child.pid === undefined) finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
  });
}

/**
 * Whether the process PID is ANCESTOR or was started by it, through any number of parents: true,
 * false, or null when the process table cannot be read (no ps, or PID has gone). It asks ps for
 * process ids and parents alone, never a command line. Never rejects.
 */
export function startedBy(pid: number, ancestor: number, ps = "ps"): Promise<boolean | null> {
  return new Promise((resolve) => {
    try {
      execFile(ps, ["-A", "-o", "pid=,ppid="], { timeout: 3_000, maxBuffer: 4 * 1024 * 1024, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }, (error, stdout) => {
        if (error) return resolve(null);
        const parent = new Map<number, number>();
        for (const line of String(stdout).split("\n")) {
          const match = /^\s*([0-9]{1,10})\s+([0-9]{1,10})\s*$/.exec(line);
          if (match) parent.set(Number(match[1]), Number(match[2]));
        }
        if (!parent.has(pid)) return resolve(null);
        for (let at = pid, steps = 0; steps < 64; steps++) {
          if (at === ancestor) return resolve(true);
          const up = parent.get(at);
          if (up === undefined || up === at || up <= 0) return resolve(false);
          at = up;
        }
        resolve(false);
      });
    } catch {
      resolve(null);
    }
  });
}

export interface DoorbellHandle {
  readonly pid: number | undefined;
  stop(): void;
}

export interface DoorbellOptions {
  env?: NodeJS.ProcessEnv;
  maxLine?: number;
  /** Add --hold (agent-mail 2.6): the doorbell keeps the name's reader lock for PARENT's session. */
  hold?: boolean;
}

/**
 * Start `agent-mail watch --doorbell --forever --parent PARENT`. Each complete
 * stdout line of at most maxLine characters goes to onLine; a longer one is
 * dropped whole. onExit runs once, when the doorbell ends or cannot start.
 */
export function startDoorbell(
  bin: string,
  parentPid: number,
  onLine: (line: string) => void,
  onExit: (code: number | null, signal: string | null) => void,
  opts: DoorbellOptions = {},
): DoorbellHandle {
  const maxLine = opts.maxLine ?? MAX_LINE;
  let exited = false;
  // A callback that throws must not escape into the stream's event emitter,
  // where it would become an uncaught exception in Pi.
  const deliver = (line: string) => {
    try {
      onLine(line);
    } catch {
      // The controller owns its own failures; a line is never worth Pi's process.
    }
  };
  const finish = (code: number | null, signal: string | null) => {
    if (exited) return;
    exited = true;
    try {
      onExit(code, signal);
    } catch {
      // As above.
    }
  };
  const child = launch(bin, ["watch", "--doorbell", "--forever", ...(opts.hold ? ["--hold"] : []), "--parent", String(parentPid)], opts.env);
  if (typeof child === "string") {
    queueMicrotask(() => finish(null, null));
    return { pid: undefined, stop() {} };
  }
  let buffer = "";
  let dropping = false;
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (text: string) => {
    buffer += text;
    let end = buffer.indexOf("\n");
    while (end >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (dropping) dropping = false;
      else if (line.length <= maxLine) deliver(line);
      end = buffer.indexOf("\n");
    }
    if (buffer.length > maxLine) {
      buffer = "";
      dropping = true;
    }
  });
  child.on("error", () => {
    if (child.pid === undefined) finish(null, null);
  });
  child.on("close", (code, signal) => finish(code, signal));
  // Pi's own exit never waits for the doorbell; session_shutdown stops it, and
  // --parent ends it if Pi goes first.
  child.unref();
  return {
    get pid() {
      return child.pid;
    },
    stop() {
      if (!exited) terminate(child);
    },
  };
}

export const HANDOVER_TIMEOUT_MS = 25_000;
export const HANDOVER_MAX_BYTES = 262_144;
/** How long a delivery may wait to be taken or refused; agent-mail itself gives up after 30 s. */
export const HANDOVER_DECIDE_MS = 20_000;
const HANDOVER_CLOSE_MS = 15_000;

/**
 * What `agent-mail read NAME --handover` gave. A delivery's text is agent-mail's own (the list
 * line, the banner, the frames). agent-mail commits it only after take(); refuse() puts every
 * claim back. One of the two must be called; otherwise the claims go back by themselves.
 */
export type Handover =
  | { kind: "delivery"; head: HandoverHead; text: string; take(): Promise<boolean>; refuse(): Promise<void> }
  | { kind: "empty"; head: HandoverHead }
  | { kind: "failed"; result: RunResult; reason: string | null };

export interface HandoverOptions extends RunOptions {
  decideMs?: number;
}

/** Run a handover read (see Handover). Never rejects. */
export function handoverAgentMail(bin: string, args: readonly string[], opts: HandoverOptions = {}): Promise<Handover> {
  const timeoutMs = opts.timeoutMs ?? HANDOVER_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? HANDOVER_MAX_BYTES;
  return new Promise((resolve) => {
    const result = (change: Partial<RunResult> = {}): RunResult => ({
      code: null,
      signal: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      truncated: false,
      aborted: false,
      spawnError: null,
      ...change,
    });
    if (opts.signal?.aborted) {
      resolve({ kind: "failed", result: result({ aborted: true }), reason: null });
      return;
    }
    const child = launch(bin, args, opts.env, true);
    if (typeof child === "string") {
      resolve({ kind: "failed", result: result({ spawnError: child }), reason: null });
      return;
    }
    let data = Buffer.alloc(0);
    let head: HandoverHead | null = null;
    let resolved = false;
    let closed = false;
    let exit: { code: number | null; signal: string | null } = { code: null, signal: null };
    const closeWaiters: Array<() => void> = [];
    const whenClosed = (ms: number): Promise<void> =>
      new Promise((done) => {
        if (closed) {
          done();
          return;
        }
        const timer = setTimeout(() => {
          terminate(child);
          done();
        }, ms);
        closeWaiters.push(() => {
          clearTimeout(timer);
          done();
        });
      });
    const endInput = () => {
      try {
        child.stdin?.end();
      } catch {
        // The child may have gone already.
      }
    };
    // A closed input makes agent-mail put its claims back; killing it comes second.
    const giveUp = () => {
      endInput();
      setTimeout(() => {
        if (!closed) terminate(child);
      }, KILL_GRACE_MS).unref();
    };
    const settle = (value: Handover) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve(value);
    };
    const fail = (change: Partial<RunResult>, reason: string | null = null) => {
      giveUp();
      settle({ kind: "failed", result: result({ stdout: data.toString("utf8").slice(0, 512), ...change }), reason });
    };
    const timer = setTimeout(() => fail({ timedOut: true }), timeoutMs);
    const onAbort = () => {
      if (resolved) giveUp();
      else fail({ aborted: true });
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdin?.on("error", () => {});
    const advance = () => {
      if (resolved) return;
      if (head === null) {
        const end = data.indexOf(0x0a);
        if (end < 0) {
          if (data.length > MAX_LINE) fail({ truncated: true });
          return;
        }
        const parsed = parseHandoverHead(data.subarray(0, end).toString("utf8"));
        if (parsed.kind !== "ok") {
          fail({}, parsed.kind === "error" ? `${errorWords(parsed.error)}: ${parsed.problem}` : `agent-mail's answer was not understood (${parsed.reason})`);
          return;
        }
        if (parsed.head.bytes > maxBytes) {
          fail({ truncated: true });
          return;
        }
        head = parsed.head;
        data = data.subarray(end + 1);
      }
      if (head.bytes === 0) return; // Nothing to take: the close settles it.
      if (data.length < head.bytes) return;
      const text = data.subarray(0, head.bytes).toString("utf8");
      let decided = false;
      const undecided = setTimeout(() => {
        if (!decided) {
          decided = true;
          giveUp();
        }
      }, opts.decideMs ?? HANDOVER_DECIDE_MS);
      undecided.unref?.();
      settle({
        kind: "delivery",
        head,
        text,
        async take() {
          if (decided || closed) return false;
          decided = true;
          clearTimeout(undecided);
          try {
            child.stdin?.write("ok\n");
          } catch {
            // Counted below: a child that did not take the line does not exit 0.
          }
          endInput();
          await whenClosed(HANDOVER_CLOSE_MS);
          return closed && exit.code === 0;
        },
        async refuse() {
          if (decided) return;
          decided = true;
          clearTimeout(undecided);
          endInput();
          await whenClosed(KILL_GRACE_MS * 5);
        },
      });
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (resolved) return;
      data = Buffer.concat([data, chunk]);
      if (data.length > maxBytes + MAX_LINE) {
        fail({ truncated: true });
        return;
      }
      advance();
    });
    child.on("error", (error) => {
      if (child.pid === undefined) {
        closed = true;
        settle({ kind: "failed", result: result({ spawnError: spawnCode(error) }), reason: null });
      }
    });
    child.on("close", (code, signal) => {
      closed = true;
      exit = { code, signal };
      opts.signal?.removeEventListener("abort", onAbort);
      for (const waiter of closeWaiters.splice(0)) waiter();
      if (resolved) return;
      advance();
      if (resolved) return;
      if (head !== null && head.bytes === 0 && code === 0) settle({ kind: "empty", head });
      else settle({ kind: "failed", result: result({ code, signal, stdout: data.toString("utf8").slice(0, 512) }), reason: null });
    });
  });
}
