// The extension's state machine. It decides when to probe agent-mail, what
// the light shows, and when to wake the agent; every effect (processes,
// timers, Pi) goes through Deps, so it runs the same under test as in Pi.
//
// Modes: off (before start), inactive (nothing to do: another Pi mode, no
// mailbox name, no agent-mail), error (agent-mail answered with a failure;
// probed again on the timer), full (agent-mail 2.3+: JSON status), legacy
// (agent-mail 2.2: doorbell lines only).
//
// With agent-mail 2.6 or later the extension is the session's reader
// ("native"): it takes each delivery from `agent-mail read --handover` and
// puts it into the session itself, and the model never calls receive. With
// an older agent-mail it only rings, and its notice names the receive tool.

import {
  cleanText,
  errnoCode,
  errorKind,
  errorWords,
  isMailName,
  oneLine,
  parseRefusal,
  parseRingLine,
  parseStatus,
  parseTaken,
  plainStatus,
  refusesChannelName,
  signalName,
  versionAtLeast,
  type MailStatus,
  type Refusal,
  type Ring,
  type StatusResult,
} from "./contract.ts";
import type { DoorbellHandle, Handover, RunResult } from "./process.ts";
import { deliveryText, type Flags, renderDetails, renderStatus, type Theme, type View, wakeText } from "./render.ts";
import { type AgentMailOp, classifyCall, receiveHint, toolsHint } from "./tools.ts";

export interface WakeDetails {
  name: string;
  direct: number;
  channel: number;
  digest: string;
  /** A delivery the extension read itself: how many items it holds and how many more wait. */
  items?: number;
  more?: number;
}

/** A delivery for the run that is starting, as before_agent_start hands it to Pi. */
export interface TurnDelivery {
  text: string;
  details: WakeDetails;
}

/** What one runtime hands the next in the same Pi process (after /new, /resume, /fork, /reload). */
export interface Carry {
  deferred: boolean;
  wakeOn: boolean;
  lastWakeAt: number;
  /** The bound name; in legacy mode the only way the next runtime knows it before a ring. */
  name: string | null;
  /** The session's own channel interval (/mailbox-check), null for the default. */
  channelEveryMs: number | null;
}

/** Per-process record: which instance is active, and what the last one handed over. */
export interface ProcessSlot {
  owner: object | null;
  carry: Carry | null;
}

export interface Deps {
  slot: ProcessSlot;
  /** Pi's own process: the session that agent-mail's reader lock belongs to. */
  pid: number;
  /** UNBOUND: without the name that bindName gave, to ask what agent-mail itself finds. */
  run(args: readonly string[], unbound?: boolean): Promise<RunResult>;
  /** One `agent-mail read NAME --handover` run. */
  handover(args: readonly string[]): Promise<Handover>;
  /** HOLD: the doorbell keeps the name's reader lock for this Pi (agent-mail 2.6). */
  startDoorbell(onLine: (line: string) => void, onExit: (code: number | null, signal: string | null) => void, hold: boolean): DoorbellHandle;
  /** Whether process PID is this Pi or one it started, through any number of parents; null when that cannot be told. */
  startedByPi(pid: number): Promise<boolean | null>;
  /**
   * The real, absolute path of the directory DIR as this Pi process sees it now (a relative one
   * from its working directory, symlinks followed); null when it cannot be resolved.
   */
  resolveDir(dir: string): string | null;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  isIdle(): boolean;
  /** Whether agent-mail's environment holds any source of a session name. */
  hasNameSource(): boolean;
  /**
   * Bind NAME as this Pi process's mailbox name (AGENT_MAIL_NAME, which agent-mail's runs and
   * the session's MCP server both read); null takes a binding made here away again.
   */
  bindName(name: string | null): void;
  /** The name /mailbox bound in this Pi session earlier, as the session keeps it; null for none. */
  storedName(): string | null;
  /** Keep NAME in the Pi session, so a reload, a resume or a restart binds it again. */
  storeName(name: string): void;
  toolNames(): readonly string[];
  sendWake(text: string, message: { display: boolean; details: WakeDetails }): void;
  setStatus(text: string | undefined): void;
  theme(): Theme;
}

/**
 * The dialogs of the Pi session in which John typed a command: only /mailbox uses them, to ask
 * before it creates a channel. Null where Pi has no dialog (print and JSON modes).
 */
export interface Asker {
  /** True only when John confirmed; false when he declined or dismissed the dialog. */
  confirm(title: string, message: string): Promise<boolean>;
  /** The line John typed, or undefined when he dismissed the dialog. */
  input(title: string, placeholder: string): Promise<string | undefined>;
}

export interface Config {
  wake: boolean;
  refreshMs: number;
  cooldownMs: number;
}

type Mode = "off" | "inactive" | "error" | "full" | "legacy";

export const USAGE = "usage: /mail [check | pause | resume | restart]";
export const MAILBOX_USAGE = "usage: /mailbox [NAME] [+topic | ++topic | !+topic | !++topic ...]";
const SPEC_RE = /^(!?)(\+\+?)([a-z0-9](?:[a-z0-9.]|-(?!-))*)$/;
/** agent-mail's exit status when another process holds the name's reader lock. */
const NOT_READER = 4;
/** agent-mail's largest --max-bytes. */
const READ_MAX_BYTES = 24_000;
const NO_NAME = "no mailbox name for this session";
const NAME_HINT = "name this session: /mailbox NAME [+topic ...]";
export const RECEIVE_BLOCKED =
  "agent-mail: receive was not called. In this Pi session the pi-agent-mail extension reads the session's mail and puts each " +
  "delivery into the session itself, when Pi is idle and at the start of each turn, so nothing waits that you were not given. " +
  "Never call receive here. To see a delivery again, call reread.";
const LOCK_RETRIES = 4;
const LOCK_RETRY_MS = 500;

export interface TopicSpec {
  channel: string;
  wake: boolean;
  write: boolean;
}

/**
 * A join line's words after the command: an optional name, then the topic specs. `+a` is a quiet
 * subscription, `++a` one that wakes, and a leading `!` makes the channel a write target. Null
 * when a word is none of these; the same topic twice keeps its last spec.
 */
export function parseJoinLine(text: string): { name: string | null; specs: TopicSpec[] } | null {
  const words = text.trim().split(/\s+/).filter((word) => word !== "");
  let name: string | null = null;
  if (words.length > 0 && !/^!?\+/.test(words[0] as string)) {
    name = (words.shift() as string).toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9.]|-(?!-))*$/.test(name) || name.length > 64 || name.endsWith("-")) return null;
  }
  const specs = new Map<string, TopicSpec>();
  for (const word of words) {
    const match = SPEC_RE.exec(word);
    if (!match || (match[3] as string).length > 64 || (match[3] as string).endsWith("-")) return null;
    const channel = match[3] as string;
    specs.delete(channel);
    specs.set(channel, { channel, wake: match[2] === "++", write: match[1] === "!" });
  }
  return { name, specs: [...specs.values()] };
}

export const EVERY_USAGE = "usage: /mailbox-check [TIME | default], TIME from 1m to 7d, such as 5m, 4h or 1d";
const MIN_EVERY_MS = 60_000;
const MAX_EVERY_MS = 7 * 24 * 60 * 60_000;
const UNIT_MS: Readonly<Record<string, number>> = { m: 60_000, h: 60 * 60_000, d: 24 * 60 * 60_000 };

/** "5m", "4h" or "1d" in milliseconds; null for anything else or outside 1 minute to 7 days. */
export function parseEvery(text: string): number | null {
  const match = /^([1-9][0-9]{0,4})([mhd])$/.exec(text);
  if (!match) return null;
  const ms = Number(match[1]) * (UNIT_MS[match[2] as string] as number);
  return ms >= MIN_EVERY_MS && ms <= MAX_EVERY_MS ? ms : null;
}

/** 5_400_000 as "90 min", 14_400_000 as "4 h", 86_400_000 as "1 d". */
export function everyText(ms: number): string {
  if (ms % UNIT_MS.d === 0) return `${ms / (UNIT_MS.d as number)} d`;
  if (ms % UNIT_MS.h === 0) return `${ms / (UNIT_MS.h as number)} h`;
  return `${ms / (UNIT_MS.m as number)} min`;
}
const LOG_HINT = "see ~/.local/state/agent-mail/log";
const REFRESHING: ReadonlySet<AgentMailOp> = new Set(["receive", "reread", "subscribe", "unsubscribe", "send"]);
const MAX_TRACKED_CALLS = 64;

const SPAWN_WHY: Record<string, string> = {
  ENOENT: "the program is not there",
  EACCES: "the program may not be run",
  EMFILE: "this Pi process has too many files open",
  ENFILE: "the host has too many files open",
  EAGAIN: "no more processes can be started just now",
};

/** Why agent-mail could not be started, from the errno code alone: the error's own text names the program's path. */
function spawnReason(code: string): string {
  // Only a code from the fixed list is shown, never whatever else stands in its place.
  if (errnoCode({ code }) === null) return "the program could not be started";
  return SPAWN_WHY[code] ? `${code}: ${SPAWN_WHY[code]}` : code;
}

/** How a run ended: its status, or the signal that ended it when that is a signal's name. */
function exitWords(result: RunResult): string {
  if (typeof result.code === "number" && Number.isInteger(result.code)) return String(result.code);
  return result.signal === null ? "oddly" : `on ${signalName(result.signal)}`;
}

function describeFailure(result: RunResult, parsed: StatusResult | null): string {
  if (result.spawnError) return `agent-mail could not run (${spawnReason(result.spawnError)})`;
  if (result.timedOut) return "agent-mail did not answer within 10 s";
  if (result.truncated) return "agent-mail's answer was too long";
  if (parsed?.kind === "error") return `${errorWords(parsed.error)}: ${parsed.problem}`;
  if (parsed?.kind === "invalid") return `agent-mail's answer was not understood (${parsed.reason})`;
  return `agent-mail exited ${exitWords(result)}`;
}

/** One step of a /mailbox line: a subscription to drop, or a topic to subscribe as the line gives it. */
interface JoinStep {
  op: "subscribe" | "unsubscribe";
  channel: string;
  wake: boolean;
  write: boolean;
  /** As it is listed once done: "dropped +a", "!++a". */
  label: string;
  args: string[];
  /** The same step as a call of the session's own agent-mail server. */
  call: string;
}

/** The step as something still to do: "drop +a", "!++a". */
const pendingLabel = (step: JoinStep): string => step.label.replace(/^dropped /, "drop ");

/**
 * STEP as the mailbox, read as STATUS, has it now: the step's own label when the mailbox is as
 * the step asks, and otherwise what it has instead. agent-mail accepts a subscribe that a pin
 * in its settings overrides (a pinned wake channel keeps its wakes), so an accepted step is not
 * proof of its flags.
 */
function effectLabel(status: MailStatus, step: JoinStep): string {
  const now = status.channels.find((channel) => channel.name === step.channel);
  if (step.op === "unsubscribe") return now === undefined ? step.label : `+${step.channel} is still subscribed`;
  if (now === undefined) return `${step.label} is not subscribed`;
  if (now.missing) return `${step.label} (the channel is missing)`;
  if (now.wake === step.wake && now.write === step.write) return step.label;
  const has = `${now.write ? "!" : ""}${now.wake ? "++" : "+"}${step.channel}`;
  return `${has} (asked as ${step.label}; ${now.pinned ? "the channel is pinned in agent-mail's settings, which decide" : "the mailbox has it so"})`;
}

/** True when the mailbox, as STATUS reads it, already is as STEP asks. */
function stepHolds(status: MailStatus, step: JoinStep): boolean {
  const now = status.channels.find((channel) => channel.name === step.channel);
  if (step.op === "unsubscribe") return now === undefined;
  return now !== undefined && !now.missing && now.wake === step.wake && now.write === step.write;
}

const MAILBOX_WHAT = {
  missing: "the mailbox directory does not exist",
  unreadable: "the mailbox directory cannot be read",
  unwritable: "the mailbox directory cannot be written",
  not_mailbox: "the directory agent-mail was given is not a mailbox",
  unsafe: "agent-mail refuses the mailbox: a directory inside it is a symlink or not a directory",
} as const;

/**
 * Whose the name's reader lock is, as far as the process table establishes it: a process that
 * descends from this Pi (its agent-mail server or doorbell), one that does not, or not known.
 */
type Holder = "own" | "other" | "unknown";

/**
 * Why a /mailbox step's run failed, in this extension's own words. agent-mail's text is never
 * repeated (see Refusal): a reason that is not recognized is said to be one, and the next step
 * says where John can read it.
 */
function stepReason(result: RunResult, refusal: Refusal, name: string, channel: string, holder: Holder, thrown: string | null): string {
  if (thrown !== null) return `this extension could not run agent-mail for the step: an internal error of its own (${thrown})`;
  if (result.spawnError || result.timedOut || result.truncated) return describeFailure(result, null);
  const said = ((): string => {
    switch (refusal.kind) {
      case "no_channel":
        return `there is no channel +${channel}`;
      case "not_channel":
        return `the mailbox's +${channel} is not a channel (a symlink, not this user's, or without its marker)`;
      case "reserved_channel":
        return `the channel name ${channel} is reserved`;
      case "invalid_channel":
        return `agent-mail does not accept ${channel} as a channel name`;
      case "pinned":
        return `+${channel} is pinned in agent-mail's settings, so it cannot be dropped`;
      case "too_many":
        return `${name} already has ${refusal.have} subscriptions, and agent-mail allows ${refusal.most}`;
      case "exists":
        return `the mailbox already has something named +${channel}`;
      case "name_taken":
        return `a session is named ${channel}, and a channel cannot take a session's name`;
      case "no_purpose":
        return "agent-mail found the purpose empty";
      case "purpose_long":
        return `the purpose is ${refusal.have} characters, and agent-mail allows ${refusal.most}`;
      case "lock_file":
        return `agent-mail could not open ${name}'s reader lock file (a fault of the file or its directory; nothing says that another reader holds it)`;
      case "lock_held": {
        const whose = holder === "own" ? "; this Pi started that process" : holder === "other" ? "; that process does not descend from this Pi" : "";
        return refusal.pid === null
          ? `another process holds ${name}'s reader lock`
          : `process ${refusal.pid} holds ${name}'s reader lock${refusal.session === null ? "" : `, for the session of process ${refusal.session}`}${whose}`;
      }
      case "busy":
        return `another agent-mail process of this session has ${name}'s mail in hand just now`;
      case "turn_lock":
        return `agent-mail could not open ${name}'s turn lock file (a fault of the file, not a busy reader)`;
      case "not_session":
        return "agent-mail did not accept this Pi process as the command's session";
      case "unknown_option":
        return refusal.option === null ? "this agent-mail does not know an option that it was given" : `this agent-mail does not know the option ${refusal.option}`;
      case "mailbox":
        return MAILBOX_WHAT[refusal.what];
      case "settings":
        return "agent-mail refuses its own settings (the config file or a value in it; it is not shown here)";
      case "runtime_dir":
        return "agent-mail cannot use its runtime directory";
      case "output":
        return "agent-mail could not print its answer";
      case "crash":
        return refusal.error === null ? "an internal error of agent-mail" : `an internal error of agent-mail (${refusal.error})`;
      case "silent":
        return "it gave no reason";
      case "unrecognized":
        return "it gave a reason that this extension does not recognize, so it is not shown here";
    }
  })();
  return `agent-mail exited ${exitWords(result)}: ${said}`;
}

const AGAIN = "run the same /mailbox line again: what is already done stays as it is";
/**
 * How a channel is made by hand for NAME's session. `agent-mail channel create` takes no session
 * name and makes the channel in agent-mail's usual mailbox, while agent-mail's settings can give
 * one session a mailbox directory of its own: the instruction says how to tell, and what to add.
 */
export function byHand(name: string, channel: string): string {
  return (
    `\`agent-mail channel create ${channel} --purpose "TEXT"\` in a shell makes it in agent-mail's usual mailbox; ` +
    `if \`agent-mail doctor ${name}\` names another mailbox directory than \`agent-mail doctor\` does, this session reads that one, and \`--dir DIRECTORY\` goes before \`channel\``
  );
}

/**
 * What a notice ends with where /mailbox can create no channel (WHY) and the line did not join:
 * that a topic may lack its channel, and how one is made by hand for NAME's session.
 */
export function noCreationHint(name: string, topics: readonly string[], why: string): string {
  const commands = topics.map((channel) => `\`agent-mail channel create ${channel} --purpose "TEXT"\``).join(", ");
  return (
    `agent-mail: /mailbox creates no channel here: ${why}. If a topic of this line has no channel yet, make it in a shell: ${commands}. ` +
    `That makes it in agent-mail's usual mailbox; if \`agent-mail doctor ${name}\` names another mailbox directory than \`agent-mail doctor\` does, this session reads that one, and \`--dir DIRECTORY\` goes before \`channel\`.`
  );
}

/** agent-mail's limit for a channel's purpose, in characters. */
const PURPOSE_MAX = 200;
const RUNTIME =
  "agent-mail keeps its lock files in its runtime directory (`$AGENT_MAIL_RUNTIME_DIR`, else `/tmp/agent-mail-<your uid>`): it must be a directory of yours with mode 0700, and the files in it yours";
const VERSIONS = "/reload this Pi session, and restart it if /mail still names the old agent-mail version";

/** What John can do about a /mailbox step that failed: one line, chosen by how the run failed. */
function nextStep(result: RunResult, refusal: Refusal, name: string, channel: string, holder: Holder, thrown: string | null): string {
  if (thrown !== null) return `next: ${AGAIN}. If it fails the same way, /reload this Pi session.`;
  const doctor = `\`agent-mail doctor ${name}\` in a shell says what is wrong with the mailbox and the settings in agent-mail's own words, and writes nothing`;
  if (result.spawnError) return `next: /reload this Pi session, since a switch may have replaced the agent-mail program it runs; then ${AGAIN}.`;
  if (result.timedOut) {
    return `next: wait a moment, then ${AGAIN}. A step waits while this session's own agent-mail has ${name}'s mail in hand (a delivery that Pi has not taken yet). If it fails the same way, ${doctor}.`;
  }
  if (result.truncated) return `next: ${AGAIN}. If it fails the same way, ${doctor}.`;
  switch (refusal.kind) {
    case "no_channel":
      return (
        `next: in a shell, \`agent-mail channels ${name}\` lists the channels that exist in this session's mailbox. If +${channel} is not among them, check its spelling, ` +
        `or make it: ${byHand(name, channel)}. Then ${AGAIN}.`
      );
    case "not_channel":
      return `next: \`agent-mail doctor ${name}\` in a shell names what is wrong with +${channel}, and writes nothing. Never repair a channel directory by hand while other sessions read it: ask in your own session first. Then ${AGAIN}.`;
    case "reserved_channel":
    case "invalid_channel":
    case "name_taken":
      return "next: choose another channel name (lower-case letters, digits, dots and single hyphens), and run /mailbox with it.";
    case "no_purpose":
    case "purpose_long":
      return "next: run the same /mailbox line again, and give a purpose of one line and at most 200 characters.";
    case "exists":
      return `next: \`agent-mail doctor ${name}\` in a shell names what is wrong with +${channel}, and writes nothing. Never repair a channel directory by hand while other sessions read it: ask in your own session first. Then ${AGAIN}.`;
    case "pinned":
      return `next: a pinned channel stays until its pin leaves agent-mail's settings. To go on, ${AGAIN}.`;
    case "too_many":
      return "next: name fewer topics: a /mailbox line drops every subscription it does not name, except the default channel and pinned ones.";
    case "lock_held": {
      const reload = "/reload this Pi session, and restart it if the same process still holds the lock";
      const other = `another reader of ${name} (an \`agent-mail read\` or \`watch\` in a shell, a second session with this name, or a process that an earlier Pi of this session left behind)`;
      if (holder === "own") return `next: the holder is this session's own agent-mail server or doorbell, most likely left from before a switch: ${reload}. Then ${AGAIN}.`;
      const show = refusal.pid === null ? "" : `\`ps -p ${refusal.pid} -o pid,ppid,lstart,command\` in a shell shows the holder. `;
      if (holder === "other") return `next: ${show}It does not descend from this Pi process, so it is ${other}: stop that one. Then ${AGAIN}.`;
      return `next: ${show}Whose it is could not be established here. If it is this session's own agent-mail server or doorbell, ${reload}. If it is ${other}, stop that one. Then ${AGAIN}.`;
    }
    case "busy":
      return `next: wait a moment, then ${AGAIN}. This session's own agent-mail was reading or writing ${name}'s mail.`;
    case "lock_file":
    case "turn_lock":
    case "runtime_dir":
      return `next: ${RUNTIME}. Put that right, then ${AGAIN}.`;
    case "not_session":
    case "unknown_option":
      return `next: this agent-mail and this extension are of different versions (/mail names agent-mail's): ${VERSIONS}; then ${AGAIN}.`;
    case "output":
      return `next: ${AGAIN}.`;
    case "mailbox":
    case "settings":
    case "crash":
    case "silent":
    case "unrecognized":
      return `next: ${doctor}. Put that right, then ${AGAIN}.`;
  }
}

export class Controller {
  private mode: Mode = "off";
  private allowed = false;
  private stopped = false;
  private reason = "not started";
  private problem: string | null = null;
  private name: string | null = null;
  /** True when inactive because agent-mail found no usable name; problem then holds its words. */
  private noIdentity = false;
  /** The name /mailbox bound here, or the session's stored one; null when agent-mail found its own. */
  private bound: string | null = null;
  /** agent-mail 2.6 or later: the extension reads the mail, and the model never calls receive. */
  private native = false;
  /** One read at a time: a ring's delivery and a turn's never overlap. */
  private reading: Promise<unknown> = Promise.resolve();
  /** A delivery handed to a starting run, committed once that run starts. */
  private pendingTake: Extract<Handover, { kind: "delivery" }> | null = null;
  /** The agent called an agent-mail tool in this runtime: its MCP server is running. */
  private serverSeen = false;
  private bellRefused = false;
  /** Why the last read delivered nothing; a refresh of the light does not clear it, the next good read does. */
  private readProblem: string | null = null;
  private status: MailStatus | null = null;
  private ring: Ring | null = null;
  private stale = false;
  /** Set while a /mailbox line is handled, once it is past the session's name and about its topics. */
  private wiringReached = false;
  private lastFailure: string | null = null;
  private bell: DoorbellHandle | null = null;
  private bellGen = 0;
  private bellState = "not started";
  private wakeOn: boolean;
  private deferred = false;
  private owed = false;
  private carriedName: string | null = null;
  private lastWakeAt = Number.NEGATIVE_INFINITY;
  /**
   * This session's own interval between wakes for channel posts (/mailbox-check); null: the
   * configured cooldown, as for direct mail. It lives as long as the Pi process and is handed
   * over a reload like the pause; no default and no other session changes.
   */
  private channelEveryMs: number | null = null;
  /** While later than now: a ring without direct mail is held until then, and nothing need be asked. */
  private heldUntil = 0;
  private cooldownTimer: unknown = null;
  private cooldownDue = 0;
  private interval: unknown = null;
  private inflight: Promise<void> | null = null;
  private rerun = false;
  private rechecking = false;
  private readonly calls = new Map<string, AgentMailOp>();

  constructor(
    private readonly deps: Deps,
    private readonly config: Config,
  ) {
    this.wakeOn = config.wake;
  }

  /** Begin, in Pi's MODE: only tui and rpc sessions do anything. */
  async start(mode: string): Promise<void> {
    if (this.stopped || this.mode !== "off") return;
    if (mode !== "tui" && mode !== "rpc") {
      this.mode = "inactive";
      this.reason = `Pi's ${mode} mode`;
      return;
    }
    const slot = this.deps.slot;
    if (slot.owner !== null && slot.owner !== this) {
      this.mode = "inactive";
      this.reason = "another session in this Pi process watches agent-mail";
      return;
    }
    slot.owner = this;
    if (slot.carry) {
      this.wakeOn = slot.carry.wakeOn;
      this.lastWakeAt = slot.carry.lastWakeAt;
      this.channelEveryMs = slot.carry.channelEveryMs ?? null;
      this.owed = slot.carry.deferred;
      this.carriedName = slot.carry.name;
      slot.carry = null;
    }
    this.allowed = true;
    try {
      await this.probeBound();
    } catch (error) {
      if (!this.stopped) this.becomeError("internal error", errorKind(error));
    }
  }

  /** End everything this controller started; every later callback is a no-op. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.deps.slot.owner === this) {
      this.deps.slot.owner = null;
      this.deps.slot.carry = {
        deferred: this.deferred || this.owed,
        wakeOn: this.wakeOn,
        lastWakeAt: this.lastWakeAt,
        name: this.name ?? this.carriedName,
        channelEveryMs: this.channelEveryMs,
      };
    }
    this.bellGen++;
    this.bell?.stop();
    this.bell = null;
    const pending = this.pendingTake;
    this.pendingTake = null;
    if (pending) void pending.refuse();
    this.clearInterval();
    if (this.cooldownTimer !== null) this.deps.clearTimeout(this.cooldownTimer);
    this.cooldownTimer = null;
    if (this.allowed) this.deps.setStatus(undefined);
  }

  view(): View {
    const flags: Flags = { wakeOff: !this.wakeOn, doorbellStopped: this.bellState.startsWith("stopped"), stale: this.stale || this.readProblem !== null };
    switch (this.mode) {
      case "full":
        return { mode: "full", status: this.status as MailStatus, flags };
      case "legacy":
        return { mode: "legacy", name: this.name, ring: this.ring, flags };
      case "error":
        return { mode: "error", reason: this.reason, name: this.name };
      default:
        return { mode: "inactive", reason: this.reason };
    }
  }

  // ---- failures ----

  /** Record an unexpected failure: the light goes stale and /mail says what happened. */
  private fail(error: unknown): void {
    if (this.stopped) return;
    this.stale = true;
    this.lastFailure = `internal error: ${errorKind(error)}`;
    this.render();
  }

  /** Run P in the background; whatever it throws stays here, never an unhandled rejection in Pi. */
  private background(p: Promise<unknown>): void {
    p.catch((error) => this.fail(error));
  }

  // ---- probing ----

  /** Refresh the light; never rejects. */
  private refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.inflight) {
      this.rerun = true;
      return this.inflight;
    }
    this.inflight = (async () => {
      try {
        do {
          this.rerun = false;
          try {
            await this.refreshOnce();
          } catch (error) {
            this.fail(error);
          }
        } while (this.rerun && !this.stopped);
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  private async refreshOnce(): Promise<void> {
    if (this.mode === "full") return this.refreshFull();
    if (this.mode === "legacy") return this.refreshLegacy();
    if (this.mode === "error") return this.probe();
  }

  /**
   * The first probe, without a name, and the retries while in error. Only a first probe that
   * cannot start agent-mail at all means it is not installed; while retrying, a failed start
   * (a link replaced by a switch, no file descriptors) is one more failure to retry.
   */
  private async probe(unbound = false): Promise<void> {
    const first = this.mode === "off" || this.mode === "inactive";
    const result = await this.deps.run(["pending", "--format", "json"], unbound);
    if (this.stopped) return;
    if (result.spawnError) {
      const why = describeFailure(result, null);
      return first ? this.becomeInactive(why) : this.becomeError("agent-mail could not run", why);
    }
    const parsed = result.timedOut || result.truncated ? null : parseStatus(result.stdout);
    if (parsed?.kind === "ok" && result.code === 0) return this.becomeFull(parsed.status);
    if (parsed?.kind === "error" && parsed.error === "no_identity") return this.becomeNameless(parsed.problem);
    if (parsed?.kind === "error") {
      this.name = parsed.name;
      return this.becomeError(errorWords(parsed.error), parsed.problem);
    }
    if (result.code === 2 && result.stdout.trim() === "") {
      // agent-mail 2.2 cannot say whether this session has a name; the doorbell would fail on
      // none, so a session without any name source stays silent, as it does on 2.3.
      if (!this.deps.hasNameSource()) return this.becomeNameless(null);
      return this.becomeLegacy();
    }
    return this.becomeError("no usable answer", describeFailure(result, parsed));
  }

  /**
   * The probe for a session that may carry a name from /mailbox (the Pi session keeps it).
   * agent-mail is asked without that name first, so a title that has become usable since wins;
   * only when it finds none is the kept name bound again, and only while no other session on this
   * host uses it (a copy of this Pi session, say). The binding of an earlier runtime in this
   * process stays in place meanwhile, so the session's MCP server never starts without it.
   */
  private async probeBound(): Promise<void> {
    const kept = this.deps.storedName();
    const stored = kept !== null && isMailName(kept) ? kept : null;
    if (stored === null) {
      this.deps.bindName(null);
      this.bound = null;
      return this.probe();
    }
    await this.probe(true);
    if (this.stopped) return;
    if (this.mode !== "inactive" || !this.noIdentity) {
      this.deps.bindName(null);
      this.bound = null;
      return;
    }
    const said = this.problem;
    const unbind = (problem: string | null) => {
      this.deps.bindName(null);
      this.bound = null;
      if (this.mode === "inactive") this.problem = problem;
    };
    const result = await this.deps.run(["taken", stored, "--parent", String(this.deps.pid)], true);
    if (this.stopped) return;
    const taken = result.spawnError || result.timedOut || result.truncated ? null : parseTaken(result.stdout);
    if (taken === null || taken.kind === "invalid" || taken.kind === "error") return unbind(said);
    if (taken.kind === "lock_file") {
      return unbind(`the name ${stored}, which /mailbox gave this Pi session, was not bound again: agent-mail could not open its reader lock file (a fault of the file or its directory, not another session). ${RUNTIME}`);
    }
    if (taken.kind === "taken" && taken.by !== "host") {
      return unbind(`the name ${stored}, which /mailbox gave this Pi session, is in use now: ${taken.why}`);
    }
    this.deps.bindName(stored);
    this.bound = stored;
    await this.probe();
    if (this.stopped || this.mode === "full" || this.mode === "legacy" || this.mode === "error") return;
    unbind(said);
  }

  private async refreshFull(): Promise<void> {
    const result = await this.deps.run(["pending", this.name as string, "--format", "json"]);
    if (this.stopped) return;
    const parsed = result.spawnError || result.timedOut || result.truncated ? null : parseStatus(result.stdout);
    // agent-mail answers on standard output alone: an answer beside anything on standard error is no clean one.
    if (parsed?.kind === "ok" && result.code === 0 && result.signal === null && result.stderr.trim() === "" && parsed.status.name === this.name) {
      this.status = parsed.status;
      this.stale = false;
      this.lastFailure = null;
    } else {
      this.stale = true;
      this.lastFailure = describeFailure(result, parsed);
    }
    this.render();
  }

  private async refreshLegacy(): Promise<void> {
    if (this.name !== null) {
      const ring = await this.contextRing();
      if (this.stopped) return;
      if (ring === "failed") this.stale = true;
      else {
        this.ring = ring;
        this.stale = false;
      }
    }
    this.render();
  }

  /** What rings for the bound name now: a ring, null for nothing, or "failed". */
  private async contextRing(): Promise<Ring | null | "failed"> {
    const result = await this.deps.run(["pending", this.name as string, "--format", "context"]);
    if (result.spawnError || result.timedOut || result.truncated || result.code !== 0) return "failed";
    const text = result.stdout.replace(/\r?\n$/, "");
    if (text === "") return null;
    const ring = parseRingLine(text);
    return ring && ring.name === this.name ? ring : "failed";
  }

  // ---- mode changes ----

  private becomeFull(status: MailStatus): void {
    const first = this.mode !== "full";
    this.mode = "full";
    this.name = status.name;
    this.status = status;
    this.stale = false;
    this.problem = null;
    this.noIdentity = false;
    this.native = versionAtLeast(status.agentMail, 2, 6);
    if (first) this.startBell();
    this.takeOwed();
    this.ensureInterval();
    this.render();
  }

  private becomeLegacy(): void {
    this.mode = "legacy";
    this.problem = null;
    this.noIdentity = false;
    this.native = false;
    if (this.name === null) this.name = this.carriedName;
    this.carriedName = null;
    this.startBell();
    this.takeOwed();
    this.ensureInterval();
    this.render();
  }

  /** A wake the previous runtime still owed is checked at the first tick, never at once. */
  private takeOwed(): void {
    if (!this.owed) return;
    this.owed = false;
    this.deferred = true;
  }

  private becomeError(reason: string, problem: string): void {
    this.mode = "error";
    this.reason = reason;
    this.problem = problem;
    this.ensureInterval();
    this.render();
  }

  private becomeInactive(reason: string): void {
    this.mode = "inactive";
    this.reason = reason;
    this.noIdentity = false;
    this.native = false;
    this.clearInterval();
    this.render();
  }

  /** Inactive because no name binds: PROBLEM is what agent-mail said of it, when it said anything. */
  private becomeNameless(problem: string | null): void {
    this.becomeInactive(NO_NAME);
    this.noIdentity = true;
    this.problem = problem;
  }

  private ensureInterval(): void {
    if (this.interval === null) this.interval = this.deps.setInterval(() => this.background(this.tick()), this.config.refreshMs);
  }

  /** The refresh timer: the light, then any deferred wake while Pi is idle. */
  private async tick(): Promise<void> {
    await this.refresh();
    if (this.stopped) return;
    // A doorbell that found the reader lock held by another session tries again: the holder may have gone.
    if (this.bellRefused && this.bell === null && (this.mode === "full" || this.mode === "legacy")) this.startBell();
    if (this.deferred && this.deps.isIdle()) await this.recheck();
  }

  private clearInterval(): void {
    if (this.interval !== null) this.deps.clearInterval(this.interval);
    this.interval = null;
  }

  private render(): void {
    if (!this.stopped) this.deps.setStatus(renderStatus(this.view(), this.deps.theme()));
  }

  // ---- the doorbell ----

  private startBell(): void {
    if (this.stopped || this.bell) return;
    const gen = ++this.bellGen;
    this.bellState = "running";
    this.bellRefused = false;
    this.bell = this.deps.startDoorbell(
      (line) => {
        if (gen === this.bellGen) this.onDoorbellLine(line);
      },
      (code, signal) => {
        if (gen === this.bellGen) this.onDoorbellExit(code, signal);
      },
      this.native,
    );
  }

  private onDoorbellExit(code: number | null, signal: string | null): void {
    if (this.stopped) return;
    this.bell = null;
    this.bellGen++;
    const how = code !== null ? `exit ${code}` : signal === null ? "signal unknown" : `signal ${signalName(signal)}`;
    this.bellRefused = this.native && code === NOT_READER;
    this.bellState = this.bellRefused
      ? `stopped (another session holds ${this.name ?? "this name"}'s reader lock, or its lock file cannot be opened; tried again every ${Math.round(this.config.refreshMs / 1000)} s; ${LOG_HINT})`
      : `stopped (${how}; ${LOG_HINT})`;
    this.render();
  }

  /** One stdout line from the doorbell. */
  onDoorbellLine(line: string): void {
    if (this.stopped || (this.mode !== "full" && this.mode !== "legacy")) return;
    const ring = parseRingLine(line);
    if (!ring) return;
    if (this.mode === "legacy") {
      if (this.name === null) this.name = ring.name;
      if (ring.name !== this.name) return;
      this.ring = ring;
      this.render();
    } else if (ring.name !== this.name) {
      return;
    }
    this.background(this.refresh());
    this.considerWake(ring);
  }

  // ---- waking ----

  /**
   * How long until RING may wake: the configured cooldown since the last wake, or for a ring
   * with no direct mail the session's own channel interval when it has one. Without a ring,
   * the shortest wait any ring could have.
   */
  private cooldownLeft(ring: Ring | null = null): number {
    const span = ring !== null && this.holds(ring) ? Math.max(this.channelEveryMs as number, this.config.cooldownMs) : this.config.cooldownMs;
    return this.lastWakeAt + span - this.deps.now();
  }

  /** Whether RING is one the session's channel interval applies to: channel posts only. */
  private holds(ring: Ring): boolean {
    return ring.direct === 0 && this.channelEveryMs !== null;
  }

  private considerWake(ring: Ring): void {
    if (!this.wakeOn) return;
    const wait = this.cooldownLeft(ring);
    if (wait <= 0 && this.deps.isIdle()) {
      if (this.native) {
        // Deferred until the delivery is in: a read that fails or finds Pi busy is tried again.
        this.deferred = true;
        this.background(this.deliver());
      } else this.wake(ring);
      return;
    }
    // The doorbell rings again, with its totals, for each new message: a later ring with direct
    // mail ends the hold here.
    this.heldUntil = this.holds(ring) && wait > 0 ? this.deps.now() + wait : 0;
    this.deferred = true;
    if (wait > 0) this.armCooldown(wait);
  }

  /** One timer for the deferred wake; a wait that ends sooner than the armed one replaces it. */
  private armCooldown(ms: number): void {
    const due = this.deps.now() + ms;
    if (this.cooldownTimer !== null) {
      if (this.cooldownDue <= due) return;
      this.deps.clearTimeout(this.cooldownTimer);
    }
    this.cooldownDue = due;
    this.cooldownTimer = this.deps.setTimeout(() => {
      this.cooldownTimer = null;
      if (!this.stopped && this.deferred && this.deps.isIdle()) this.background(this.recheck());
    }, ms);
  }

  /** Run FN after every read before it has ended, whatever became of them. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.reading.then(fn, fn);
    this.reading = next.catch(() => undefined);
    return next;
  }

  /**
   * One handover read of NAME's mail, with the largest batch agent-mail allows: nothing cuts a
   * custom message short as a harness cuts tool output, and a backlog then takes fewer turns.
   */
  private readArgs(name: string): string[] {
    return ["read", name, "--handover", "--max-bytes", String(READ_MAX_BYTES), "--session", String(this.deps.pid)];
  }

  private describeHandover(h: Extract<Handover, { kind: "failed" }>): string {
    if (h.reason) return h.reason;
    if (h.result.code === NOT_READER) return `another session holds ${this.name ?? "this name"}'s reader lock or its turn, or a lock file cannot be opened (${LOG_HINT})`;
    return describeFailure(h.result, null);
  }

  private deliveryDetails(h: Extract<Handover, { kind: "delivery" }>): WakeDetails {
    return { name: h.head.name, direct: 0, channel: 0, digest: "", items: h.head.items, more: h.head.more };
  }

  /**
   * Read the session's mail and put it into the session, starting a turn; only while Pi is idle.
   * agent-mail commits the batch only after Pi took the message, so a delivery that Pi could not
   * take goes back whole and comes again. Never rejects.
   */
  private deliver(): Promise<"delivered" | "empty" | "busy" | "failed"> {
    return this.exclusive(async () => {
      try {
        if (this.stopped || !this.native || this.mode !== "full" || this.name === null) return "failed";
        if (!this.deps.isIdle()) {
          this.deferred = true;
          return "busy";
        }
        const h = await this.deps.handover(this.readArgs(this.name));
        if (this.stopped) {
          if (h.kind === "delivery") await h.refuse();
          return "failed";
        }
        if (h.kind === "failed") {
          this.readProblem = this.describeHandover(h);
          this.deferred = true;
          this.render();
          return "failed";
        }
        if (h.kind === "empty") {
          this.deferred = false;
          this.heldUntil = 0;
          this.readFine();
          return "empty";
        }
        if (h.head.name !== this.name || !this.deps.isIdle()) {
          await h.refuse();
          this.deferred = true;
          return h.head.name === this.name ? "busy" : "failed";
        }
        try {
          this.deps.sendWake(deliveryText(h.head.name, h.head.items, h.head.more, h.text), { display: true, details: this.deliveryDetails(h) });
        } catch (error) {
          await h.refuse();
          this.deferred = true;
          this.readProblem = `Pi did not take the delivery, which went back (${errorKind(error)})`;
          this.render();
          return "failed";
        }
        this.lastWakeAt = this.deps.now();
        this.heldUntil = 0;
        // More than one batch waits: the rest follows when Pi has settled.
        this.deferred = h.head.more > 0;
        if (await h.take()) this.readFine();
        else this.notCommitted();
        if (!this.stopped) this.background(this.refresh());
        return "delivered";
      } catch (error) {
        this.deferred = true;
        this.fail(error);
        return "failed";
      }
    });
  }

  private notCommitted(): void {
    if (this.stopped) return;
    this.readProblem = "a delivery reached the session, but agent-mail did not commit it: the same mail will be delivered again";
    this.render();
  }

  private readFine(): void {
    if (this.readProblem === null) return;
    this.readProblem = null;
    if (!this.stopped) this.render();
  }

  /**
   * A run is starting (before_agent_start). When anything waits, read it and hand it to that run;
   * when nothing does, do nothing at all. OWN: the run was started by this extension's own
   * delivery. The batch is committed once the run has started (onRunStart). Never rejects.
   */
  async onTurnStart(own: boolean): Promise<TurnDelivery | null> {
    if (this.stopped || own || !this.native || this.mode !== "full" || this.name === null) return null;
    return this.exclusive(async () => {
      try {
        const stale = this.pendingTake;
        this.pendingTake = null;
        if (stale) await stale.refuse();
        if (this.stopped || !this.native || this.mode !== "full" || this.name === null) return null;
        const name = this.name;
        const result = await this.deps.run(["pending", name, "--format", "json"]);
        if (this.stopped) return null;
        const parsed = result.spawnError || result.timedOut || result.truncated ? null : parseStatus(result.stdout);
        if (parsed?.kind !== "ok" || result.code !== 0 || parsed.status.name !== name) {
          this.stale = true;
          this.lastFailure = describeFailure(result, parsed);
          this.render();
          return null;
        }
        const status = parsed.status;
        this.status = status;
        this.stale = false;
        this.lastFailure = null;
        this.render();
        if (status.direct === 0 && status.broadcast === 0 && !status.channels.some((c) => c.unread > 0 && !c.missing)) return null;
        const h = await this.deps.handover(this.readArgs(name));
        if (this.stopped) {
          if (h.kind === "delivery") await h.refuse();
          return null;
        }
        if (h.kind === "failed") {
          this.readProblem = this.describeHandover(h);
          this.render();
          return null;
        }
        if (h.kind === "empty") {
          this.readFine();
          return null;
        }
        if (h.head.name !== name) {
          await h.refuse();
          return null;
        }
        this.pendingTake = h;
        return { text: deliveryText(h.head.name, h.head.items, h.head.more, h.text), details: this.deliveryDetails(h) };
      } catch (error) {
        this.fail(error);
        return null;
      }
    });
  }

  /** The run has started with its messages: commit the delivery it was handed. */
  onRunStart(): void {
    const h = this.pendingTake;
    if (this.stopped || h === null) return;
    this.pendingTake = null;
    this.lastWakeAt = this.deps.now();
    if (h.head.more > 0) this.deferred = true;
    this.background(
      h.take().then((taken) => {
        if (taken) this.readFine();
        else this.notCommitted();
        if (!this.stopped) return this.refresh();
        return undefined;
      }),
    );
  }

  /**
   * The reason to refuse a tool call, or null: with the extension as the reader, the model's own
   * receive is never needed, and it is stopped before it reaches the MCP server.
   */
  blocks(toolName: string, args: unknown): string | null {
    return this.reads() && classifyCall(toolName, args) === "receive" ? RECEIVE_BLOCKED : null;
  }

  /**
   * True while the extension is this session's reader, so the agent itself reads nothing. While
   * another holder keeps the lock from the doorbell (a server older than 2.6 that this session
   * still runs, say), the extension cannot read, and the agent's own receive is let through.
   */
  reads(): boolean {
    return !this.stopped && this.native && this.mode === "full" && !this.bellRefused;
  }

  /** Send the notice. A failure leaves the wake deferred, to be tried again at the next check. */
  private wake(ring: Ring): boolean {
    try {
      const hint = receiveHint(this.deps.toolNames());
      this.deps.sendWake(wakeText(ring.name, ring.direct, ring.channel, hint), {
        display: false,
        details: { name: ring.name, direct: ring.direct, channel: ring.channel, digest: ring.digest },
      });
    } catch (error) {
      this.deferred = true;
      this.fail(error);
      return false;
    }
    this.deferred = false;
    this.heldUntil = 0;
    this.lastWakeAt = this.deps.now();
    return true;
  }

  /** A deferred wake, once Pi is idle: wake only if mail still rings. */
  private async recheck(): Promise<void> {
    if (this.stopped || !this.deferred || !this.wakeOn || this.name === null || this.rechecking) return;
    if (this.mode !== "full" && this.mode !== "legacy") return;
    // A held channel post asks agent-mail nothing until its interval ends.
    const wait = Math.max(this.cooldownLeft(), this.heldUntil - this.deps.now());
    if (wait > 0) {
      this.armCooldown(wait);
      return;
    }
    this.rechecking = true;
    try {
      const ring = await this.contextRing();
      if (this.stopped || ring === "failed") return;
      if (ring === null) {
        this.deferred = false;
        return;
      }
      // The ring is now known: one without direct mail waits out the session's channel interval.
      const held = this.holds(ring) ? this.cooldownLeft(ring) : 0;
      if (held > 0) {
        this.heldUntil = this.deps.now() + held;
        this.armCooldown(held);
        return;
      }
      if (this.deferred && this.wakeOn && this.deps.isIdle()) {
        if (this.native) await this.deliver();
        else this.wake(ring);
      }
    } finally {
      this.rechecking = false;
    }
  }

  /**
   * Pi has settled: refresh the light, and wake if a deferred ring still rings.
   * After an abort (Escape) John gets his turn first: nothing is checked until the next tick.
   */
  async onSettled(aborted = false): Promise<void> {
    if (this.stopped || (this.mode !== "full" && this.mode !== "legacy")) return;
    if (aborted && this.cooldownTimer !== null) {
      this.deps.clearTimeout(this.cooldownTimer);
      this.cooldownTimer = null;
    }
    // A delivery handed to a run that never started goes back, and comes again.
    const unstarted = this.pendingTake;
    this.pendingTake = null;
    if (unstarted) {
      this.deferred = true;
      this.background(unstarted.refuse());
    }
    this.background(this.refresh());
    if (this.deferred && !aborted) {
      try {
        await this.recheck();
      } catch (error) {
        this.fail(error);
      }
    }
  }

  // ---- the agent's own agent-mail calls ----

  onToolStart(id: string, toolName: string, args: unknown): void {
    if (this.stopped) return;
    const op = classifyCall(toolName, args);
    if (op === null) return;
    this.serverSeen = true;
    if (this.calls.size >= MAX_TRACKED_CALLS) this.calls.delete(this.calls.keys().next().value as string);
    this.calls.set(id, op);
  }

  /**
   * A finished call: the light refreshes after anything that changes what waits. A receive
   * never cancels a deferred wake by itself; the settle-time check asks agent-mail whether
   * mail still rings, so a failed or partial receive still leads to a wake.
   */
  onToolEnd(id: string, toolName: string): void {
    if (this.stopped) return;
    const op = this.calls.get(id) ?? classifyCall(toolName, undefined);
    this.calls.delete(id);
    if (op === null || (this.mode !== "full" && this.mode !== "legacy")) return;
    if (REFRESHING.has(op)) this.background(this.refresh());
  }

  // ---- /mail ----

  private wakeState(): string {
    if (!this.wakeOn) return this.config.wake ? "paused (/mail resume)" : "off (PI_AGENT_MAIL_WAKE=0; /mail resume)";
    const every = this.channelEveryMs === null ? "" : `; channel posts at most once every ${everyText(this.channelEveryMs)} (/mailbox-check)`;
    const waits = this.channelEveryMs === null ? "on (one waits for Pi to settle)" : "on (one waits for Pi to settle or for its interval)";
    return (this.deferred ? waits : "on") + every;
  }

  private details(): string {
    const lines = [renderDetails(this.view(), this.bellState, this.wakeState())];
    if (this.mode === "full") {
      lines.push(
        this.native
          ? "mail is read by: this extension, which delivers it into the session (the agent never calls receive)"
          : "mail is read by: the agent (agent-mail before 2.6: a wake names the receive tool)",
      );
      if (this.bound !== null) lines.push(`the name was given with /mailbox, and this Pi session keeps it`);
    }
    if (this.mode === "inactive" && this.noIdentity) {
      if (this.problem) lines.push(`agent-mail says: ${this.problem}`);
      lines.push(NAME_HINT);
    }
    if (this.mode === "error" && this.problem) lines.push(`agent-mail says: ${this.problem}`);
    if (this.readProblem !== null) lines.push(`the last read failed: ${this.readProblem}`);
    if (this.stale && this.lastFailure) lines.push(`the last refresh failed: ${this.lastFailure}`);
    return lines.join("\n");
  }

  /** One /mail command; never rejects. */
  async command(args: string): Promise<string> {
    try {
      return await this.commandOnce(args);
    } catch (error) {
      this.fail(error);
      return `agent-mail: /mail failed: ${errorKind(error)}`;
    }
  }

  /** Run one agent-mail command that needs the name's reader lock, waiting out a holder a few times. */
  private async locked(args: readonly string[]): Promise<RunResult> {
    for (let attempt = 0; ; attempt++) {
      const result = await this.deps.run(args);
      if (this.stopped || result.code !== NOT_READER || attempt >= LOCK_RETRIES) return result;
      await new Promise<void>((resolve) => this.deps.setTimeout(resolve, LOCK_RETRY_MS));
    }
  }

  /**
   * /mailbox [NAME] [specs]: this session's join line, wired here instead of by the agent. The
   * line is the whole configuration, as in the mailbox skill it replaces in Pi: every runtime
   * subscription it does not name is dropped, except the default channel and pinned ones; the
   * default channel is subscribed quietly; then each spec is subscribed with both flags given.
   * NAME, when given, must be the bound name: nothing is changed otherwise. A refusal stops the
   * wiring at that step and says which step, why (in this extension's words, never agent-mail's
   * text), what was done before it, what the mailbox shows of the rest, and what to do next.
   * Never rejects.
   *
   * ASK is the dialogs of the session John typed the command in, or null where there are none.
   * With it, a channel the line needs that does not exist is created first, but only after John
   * confirmed it and gave its purpose, each in a dialog of its own (see createMissing), and only
   * with agent-mail 2.5 or later, where asking whether a channel exists writes nothing. Only
   * this command creates a channel, and only so: no mail and no turn of the agent reaches it.
   */
  async mailbox(args: string, ask: Asker | null = null, byHandHint = true): Promise<string> {
    const text = await this.mailboxLine(args, ask);
    try {
      // Where no channel can be created (no dialog, or an agent-mail before 2.5), a line that did
      // not join may have failed for a channel that does not exist, at that topic, before the
      // line reached it, or before the session could be wired at all. So its notice always says
      // how a channel is made by hand (unless the caller says it itself: BYHANDHINT false).
      const line = parseJoinLine(args);
      const status = this.status;
      // A notice about the session's name (not bound, in use, another name) is not about channels.
      if (!byHandHint || this.stopped || line === null || line.specs.length === 0 || !this.wiringReached) return text;
      const old = status !== null && !versionAtLeast(status.agentMail, 2, 5);
      if (ask !== null && !old) return text;
      if (/^agent-mail: \S+ joined: /m.test(text) || text.includes("agent-mail channel create")) return text;
      const why = ask === null ? "this Pi has no dialog to ask in" : "that needs agent-mail 2.5.0 or later";
      return `${text}\n${noCreationHint(this.name ?? line.name ?? "SESSION", line.specs.map((spec) => spec.channel), why)}`;
    } catch (error) {
      this.fail(error);
      return text;
    }
  }

  /** The line itself (see mailbox). */
  private async mailboxLine(args: string, ask: Asker | null): Promise<string> {
    this.wiringReached = false;
    // What agent-mail has accepted so far and the step in hand, for the notice of a failure that nothing foresaw.
    const accepted: JoinStep[] = [];
    let current: JoinStep | null = null;
    // Set once every step was accepted: nothing that fails after that is a failed step.
    let wired: string | null = null;
    try {
      if (this.stopped) return "agent-mail: stopped";
      const line = parseJoinLine(args);
      if (line === null) return `agent-mail: that join line has a word that is not a name or a topic; nothing was changed\n${MAILBOX_USAGE}`;
      if (this.mode === "inactive" && this.allowed) await this.probeBound();
      else await this.refresh();
      if (this.stopped) return "agent-mail: stopped";
      let note: string[] = [];
      if (this.mode === "inactive" && this.allowed && this.noIdentity) {
        if (line.name === null) {
          return [`agent-mail: this session has no mailbox name${this.problem ? `: ${this.problem}` : ""}. Nothing was changed.`, NAME_HINT].join("\n");
        }
        const refusal = await this.bind(line.name);
        if (this.stopped) return "agent-mail: stopped";
        if (typeof refusal === "string") return refusal;
        note = refusal;
      }
      if (this.mode !== "full" || this.name === null || this.status === null) {
        // The session's name is not in question here: the line itself could not be wired.
        this.wiringReached = true;
        const why = this.mode === "legacy" ? "/mailbox needs agent-mail 2.3 or later" : "/mailbox cannot wire this session now";
        return `agent-mail: ${why}; nothing was changed\n${this.details()}`;
      }
      const name = this.name;
      if (line.name !== null && line.name !== name) {
        const source = this.bound === name ? "it was given with /mailbox in this Pi session" : "the name comes from its agent-deck title";
        return `agent-mail: this session's mailbox name is ${name}, not ${cleanText(line.name, 64)}: ${source}. Nothing was changed.`;
      }
      if (line.specs.length === 0) return [...note, this.details(), MAILBOX_USAGE].join("\n");
      this.wiringReached = true;
      const status = this.status;
      const keep = new Set([status.defaultChannel, ...line.specs.map((spec) => spec.channel)]);
      // With agent-mail 2.6 this Pi's own runs pass the reader lock that its doorbell or MCP server holds.
      const mine = this.native ? ["--session", String(this.deps.pid)] : [];
      const named = new Set(line.specs.map((spec) => spec.channel));
      const all = named.has(status.defaultChannel) ? line.specs : [{ channel: status.defaultChannel, wake: false, write: false }, ...line.specs];
      // The steps of the line, from the subscriptions as FROM has them.
      const plan = (from: MailStatus, pin: readonly string[]): JoinStep[] => [
        ...from.channels
          .filter((channel) => !keep.has(channel.name) && !channel.pinned)
          .map((channel) => ({
            op: "unsubscribe" as const,
            channel: channel.name,
            wake: false,
            write: false,
            label: `dropped +${channel.name}`,
            args: [...pin, "unsubscribe", name, channel.name, ...mine],
            call: `unsubscribe {"channel": "${channel.name}"}`,
          })),
        ...all.map((spec) => ({
          op: "subscribe" as const,
          channel: spec.channel,
          wake: spec.wake,
          write: spec.write,
          label: `${spec.write ? "!" : ""}${spec.wake ? "++" : "+"}${spec.channel}`,
          args: [...pin, "subscribe", name, spec.channel, spec.wake ? "--wake" : "--no-wake", spec.write ? "--write" : "--no-write", ...mine],
          call: `subscribe {"channel": "${spec.channel}", "wake": ${spec.wake}, "write": ${spec.write}}`,
        })),
      ];
      // The mailbox directory the line is wired in, once a channel of it had to be created: the
      // creation names it to agent-mail, and so does every step after it, so that what John
      // confirmed for one mailbox is never wired in another, whatever the settings say by then.
      let dir: string | null = null;
      // Asking whether a channel exists must write nothing. Before agent-mail 2.5 a `pending` that
      // pins a channel publishes it in the session's member record as a subscription, so with an
      // older agent-mail nothing is asked and nothing is created: the line is wired as it always was.
      // After a refresh that failed, neither the session's subscriptions nor agent-mail's version
      // is known: the last reading may be of another agent-mail. Nothing is asked of agent-mail
      // or of John on the strength of it, and no subscription is changed.
      if (ask !== null && this.stale) {
        return [
          ...note,
          "agent-mail: /mailbox did not wire this line: agent-mail gave no usable answer when it was asked for this session's subscriptions, so neither they nor its version could be established. You were asked nothing.",
          "wired: nothing. No channel was created, and no subscription was changed.",
          `not wired: ${plan(status, []).filter((step) => step.op === "subscribe").map(pendingLabel).join(", ")}`,
          `next: ${AGAIN}. If it answers this again, \`agent-mail doctor ${name}\` in a shell says what is wrong with the mailbox and the settings in agent-mail's own words, and writes nothing.`,
          this.details(),
        ].join("\n");
      }
      if (ask !== null && versionAtLeast(status.agentMail, 2, 5)) {
        const made = await this.createMissing(name, status, all.map((spec) => spec.channel), ask, note, plan(status, []).map(pendingLabel).join(", "), !this.stale);
        if (this.stopped) return "agent-mail: stopped";
        // A notice: something was not created, so no subscription was changed.
        if (typeof made === "string") return made;
        note = [...note, ...made.created];
        dir = made.dir;
      }
      const pin = dir === null ? [] : [`--dir=${dir}`];
      /** The session's subscriptions in the mailbox the line is wired in; null when they cannot be read. */
      const readPinned = async (): Promise<MailStatus | null> => {
        if (dir === null) return this.stale ? null : this.status;
        try {
          const result = await this.deps.run([...pin, "pending", name, "--format", "json"]);
          const parsed = result.spawnError || result.timedOut || result.truncated ? null : parseStatus(result.stdout);
          return parsed?.kind === "ok" && result.code === 0 && parsed.status.name === name ? parsed.status : null;
        } catch (error) {
          this.fail(error);
          return null;
        }
      };
      // The subscriptions as they are when the steps are made: read again after the dialogs,
      // which can stay open for as long as John likes.
      let latest = status;
      if (dir !== null) {
        await this.refresh();
        if (this.stopped) return "agent-mail: stopped";
        latest = (await readPinned()) ?? status;
        if (this.stopped) return "agent-mail: stopped";
      }
      const steps = plan(latest, pin);
      // What agent-mail accepted is not yet what the mailbox has: a pin in the settings overrides a
      // subscribe's flags, and a run can fail after its change was saved. So every list below is
      // made from the mailbox as read afterwards, and says so when it could not be read.
      const readBack = async (): Promise<MailStatus | null> => {
        await this.refresh();
        return readPinned();
      };
      /** Said when the session no longer reads the mailbox the line was wired in. */
      const movedNote = async (): Promise<string[]> =>
        dir !== null && (await this.mailboxDir(name)) !== dir
          ? [
              "agent-mail: note: agent-mail's settings changed while the line was wired. It was wired in the mailbox directory this session read when the line was typed; the session reads another now, or the one it reads cannot be established. " +
                "/mail and the details here show the one it reads now. Run the same /mailbox line again to wire that one.",
            ]
          : [];
      const doneLine = (now: MailStatus | null): string[] => {
        if (accepted.length === 0) return [];
        if (now === null) return [`accepted before it, and not read back: ${accepted.map((one) => one.label).join(", ")}`];
        return [`done before it: ${accepted.map((one) => effectLabel(now, one)).join(", ")}`];
      };
      for (const [index, step] of steps.entries()) {
        // A run that throws is a failed step like any other: the notice still names the step,
        // what the mailbox has, and what to do.
        current = step;
        let result: RunResult;
        let thrown: string | null = null;
        try {
          result = await this.locked(step.args);
        } catch (error) {
          this.fail(error);
          thrown = errorKind(error);
          result = { code: null, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false, aborted: false, spawnError: null };
        }
        if (this.stopped) return "agent-mail: stopped";
        if (thrown === null && result.code === 0) {
          accepted.push(step);
          continue;
        }
        const refusal = parseRefusal(result.stderr, name, step.channel);
        const holder = await this.holderOf(refusal);
        if (this.stopped) return "agent-mail: stopped";
        const now = await readBack();
        if (this.stopped) return "agent-mail: stopped";
        const moved = await movedNote();
        if (this.stopped) return "agent-mail: stopped";
        const left = steps.slice(index);
        const held = now === null ? [] : left.filter((one) => stepHolds(now, one));
        const open = now === null ? left : left.filter((one) => !stepHolds(now, one));
        const head = [
          `agent-mail: ${step.op} +${step.channel} failed; the wiring stopped there.`,
          `why: ${stepReason(result, refusal, name, step.channel, holder, thrown)}`,
          ...note,
          ...doneLine(now),
          ...moved,
        ];
        // Before agent-mail 2.6 the session's own server keeps the lock while it lives, and only
        // it can change the subscriptions then: every step that is left goes to it, as it always
        // did, the ones the mailbox already shows among them (a subscribe is what records a
        // subscription, whatever a pin in the settings shows meanwhile). A holder that this Pi
        // did not start is another reader, which no call of the agent's can pass, and a lock
        // file that cannot be opened is held by no one: those are refusals like any other.
        const maybeServer = refusal.kind === "lock_held" || refusal.kind === "silent" || refusal.kind === "unrecognized";
        const serverLock = thrown === null && result.code === NOT_READER && !this.native && holder !== "other" && maybeServer;
        // The agent's own server takes no directory: it wires where the session reads at that
        // moment. So nothing is handed to it for a line that is pinned to the directory of a
        // creation; such a line is finished by /mailbox itself, once the server lets go.
        if (serverLock && dir === null) return this.handOver(name, head, left, now, refusal, holder);
        const next = serverLock
          ? `next: this session's own agent-mail server most likely holds ${name}'s reader lock, as it does for some minutes after the agent's last mail call. ` +
            "The agent was not asked to finish this line, because its server cannot be told which mailbox directory to wire in. " +
            `Wait a few minutes, then ${AGAIN}; what was created exists now, so nothing is asked about it.`
          : nextStep(result, refusal, name, step.channel, holder, thrown);
        if (now === null) {
          return [
            ...head,
            `not checked: agent-mail did not answer afterwards, so whether ${left.map(pendingLabel).join(", ")} took effect is not known; /mail shows the subscriptions once it answers.`,
            next,
          ].join("\n");
        }
        return [
          ...head,
          ...(held.length > 0 ? [`in effect all the same: ${held.map(pendingLabel).join(", ")} (the mailbox has it as the line asks: agent-mail saves a change before it answers, or it was so before)`] : []),
          ...(open.length > 0 ? [`not done: ${open.map(pendingLabel).join(", ")}`] : []),
          next,
          this.details(),
        ].join("\n");
      }
      current = null;
      wired = `agent-mail: ${name} joined: ${accepted.map((one) => one.label).join(", ")} (accepted, and not read back)`;
      const now = await readBack();
      if (this.stopped) return "agent-mail: stopped";
      const joined =
        now === null
          ? `${accepted.map((one) => one.label).join(", ")} (accepted, and not read back: agent-mail did not answer afterwards)`
          : accepted.map((one) => effectLabel(now, one)).join(", ");
      wired = `agent-mail: ${name} joined: ${joined}`;
      const moved = await movedNote();
      if (this.stopped) return "agent-mail: stopped";
      // Mail that already waits: wake the agent for it now, as /mail check does. The topics are
      // wired by now, so a check that fails is said to be that, and never a failed step.
      let woke: string;
      try {
        woke = await this.check();
      } catch (error) {
        this.fail(error);
        woke = `agent-mail: the topics are wired, but the check for mail that already waits failed: an internal error of this extension (${errorKind(error)}). /mail check tries it again.`;
      }
      return [...note, wired, ...moved, woke].join("\n");
    } catch (error) {
      this.fail(error);
      const at: JoinStep | null = current;
      if (wired !== null) {
        return [wired, `agent-mail: after the topics were wired, an internal error of this extension (${errorKind(error)}); no step failed. /mail shows the subscriptions as the mailbox has them.`].join("\n");
      }
      return [
        at === null
          ? `agent-mail: /mailbox failed before any subscription step: an internal error of this extension (${errorKind(error)}).`
          : `agent-mail: ${at.op} +${at.channel} failed; the wiring stopped there.\nwhy: an internal error of this extension while it handled that step (${errorKind(error)})`,
        accepted.length > 0 ? `accepted before it, and not read back: ${accepted.map((one) => one.label).join(", ")}` : "nothing was accepted before it.",
        `next: /mail shows the subscriptions as the mailbox has them. Then ${AGAIN}. If it fails the same way, /reload this Pi session.`,
      ].join("\n");
    }
  }

  /**
   * The mailbox directory that NAME's session reads, from the mailbox line of `agent-mail doctor
   * NAME`, which writes nothing; null when it cannot be told (an unreadable or unmarked
   * mailbox, a report that does not hold the line whole). agent-mail's settings can give one
   * session a directory of its own, and `channel create` takes no session name, so /mailbox
   * hands this directory to agent-mail itself, as --dir=DIRECTORY, with every creation and with
   * every step of a line that needed one. It is one argument, through no shell, and no notice
   * shows it. It is resolved to its real, absolute path here (see Deps.resolveDir).
   */
  private async mailboxDir(name: string): Promise<string | null> {
    let result: RunResult;
    try {
      // doctor's report is text, and a directory that is missing, unreadable or no mailbox is
      // quoted in it, line breaks and all. So the report counts only beside an answer that
      // cannot be forged that way: a fresh, plain `pending` for the session, which agent-mail
      // gives only when the directory its settings name is a mailbox it can read. Then doctor
      // prints its own mailbox line. The same answer says that this agent-mail is 2.5 or
      // later, which every question about a channel needs, whatever an earlier reading said.
      const plain = await this.deps.run(["pending", name, "--format", "json"]);
      if (plain.spawnError || plain.timedOut || plain.truncated || plain.aborted || plain.stderr.trim() !== "" || plain.code !== 0 || plain.signal !== null) return null;
      const parsed = parseStatus(plain.stdout);
      if (parsed.kind !== "ok" || parsed.status.name !== name || !versionAtLeast(parsed.status.agentMail, 2, 5) || !plainStatus(plain.stdout)) return null;
      result = await this.deps.run(["doctor", name]);
    } catch (error) {
      this.fail(error);
      return null;
    }
    if (result.spawnError || result.timedOut || result.aborted) return null;
    // doctor exits 0, or 1 when it has findings. A report that was cut short for its length
    // (this extension ended the run) still holds the line whole; any other ending settles nothing.
    if (!result.truncated && (result.signal !== null || (result.code !== 0 && result.code !== 1))) return null;
    if (result.stderr.trim() !== "") return null;
    // The report is read by its structure, never by a search: its first line is doctor's own,
    // and the mailbox line follows it at once, or after doctor's own findings about that same
    // directory in their exact words. A name with a line break in it (the directory's, or a
    // file's that doctor quotes) can put a line that looks like a mailbox line anywhere else.
    const lines = result.stdout.split("\n");
    if (!/^agent-mail doctor: [0-9]{1,6} finding\(s\)$/.test(lines[0] ?? "")) return null;
    const named = lines.flatMap((line, index) => (line.startsWith("mailbox ") ? [index] : []));
    if (named.length !== 1) return null;
    const at = named[0] as number;
    if (at >= lines.length - 1) return null;
    const endings = [": ~/Mailbox, which needs no marker", ": marked with .agent-mail-mailbox-v2"];
    if (lines.some((line, index) => index !== at && endings.some((ending) => line.endsWith(ending)))) return null;
    // As agent-mail names it, a relative directory among them: agent-mail resolves it from the
    // directory it runs in, which is this Pi's for every run of this extension.
    const dir = /^mailbox (.+): (?:~\/Mailbox, which needs no marker|marked with \.agent-mail-mailbox-v2)$/.exec(lines[at] as string)?.[1];
    if (dir === undefined || dir.includes("\0")) return null;
    const unwritable = `finding: mailbox ${dir} cannot be written; agent-mail writes each send, claim and archived copy there, so check that you own it and that its mode lets you write in it (0700)`;
    const archive =
      `finding: ${name}'s archive ${dir}${dir.endsWith("/") ? "" : "/"}.${name}-read cannot be read, written and searched; ` +
      "agent-mail keeps each copy it delivers there, so check that you own it and that its mode lets you read, write and search it (0700)";
    const [owner, owned] = [`finding: mailbox ${dir} belongs to another user (uid `, "); agent-mail expects your own mailbox, and refuses the files another user owns"];
    for (const line of lines.slice(1, at)) {
      const uid = line.startsWith(owner) && line.endsWith(owned) ? line.slice(owner.length, line.length - owned.length) : "";
      if (line !== unwritable && line !== archive && !/^[0-9]{1,10}$/.test(uid)) return null;
    }
    // The directory is named to agent-mail by its real, absolute path, so that neither a
    // relative path (this Pi's working directory can change) nor a symlink can come to mean
    // another directory between the question and the creation; a later look compares real paths.
    try {
      return this.deps.resolveDir(dir);
    } catch (error) {
      this.fail(error);
      return null;
    }
  }

  /**
   * Whether the mailbox has the channel CHANNEL: asked with a `pending` for NAME that pins the
   * channel for that one run, which writes nothing with agent-mail 2.5 or later (the caller asks
   * only then: an older one would publish the pin in the session's member record). PIN is
   * empty, for the mailbox the session reads by its settings, or names a directory to agent-mail.
   *
   * "missing" and "there" come only of a plain answer for NAME that lists the channel.
   * "refused" comes only of agent-mail's refusal to take CHANNEL as a channel's name, in its
   * exact words for this session and this channel. Everything else is "unknown": a timeout, an
   * internal error, any other refusal, an answer for another name. Never rejects.
   */
  private async channelState(pin: readonly string[], name: string, channel: string): Promise<"there" | "missing" | "refused" | "unknown"> {
    try {
      const result = await this.deps.run([...pin, "pending", name, "--format", "json", "--channel", channel]);
      if (result.spawnError || result.timedOut || result.truncated || result.aborted) return "unknown";
      // agent-mail answers this question on standard output alone: anything on standard error
      // (a warning, a traceback) means the run did not go as an answer's run goes.
      if (result.stderr.trim() !== "") return "unknown";
      const parsed = parseStatus(result.stdout);
      if (parsed.kind === "ok") {
        if (result.code !== 0 || result.signal !== null || parsed.status.name !== name) return "unknown";
        // Only an agent-mail of 2.5 or later is asked: an answer that names an older one is not this program's.
        if (!versionAtLeast(parsed.status.agentMail, 2, 5) || !plainStatus(result.stdout)) return "unknown";
        const found = parsed.status.channels.find((one) => one.name === channel);
        // The channel was pinned for this run, so the answer lists it as pinned; and agent-mail
        // counts nothing in a channel that is missing. An answer that says otherwise contradicts itself.
        if (found === undefined || !found.pinned) return "unknown";
        if (found.missing) return found.unread === 0 ? "missing" : "unknown";
        return "there";
      }
      // agent-mail ends a refusal with status 1: the same words from a run that was killed, or that
      // ended with any other status, settle nothing.
      return result.code === 1 && result.signal === null && refusesChannelName(result.stdout, name, channel) ? "refused" : "unknown";
    } catch (error) {
      this.fail(error);
      return "unknown";
    }
  }

  /**
   * Before a /mailbox line is wired: create the channels among CHANNELS that do not exist, each
   * only after John confirmed it and typed its purpose in dialogs of ASK.
   *
   * Whether each channel exists is asked first, of the mailbox the session reads by its
   * settings; an answer that settles nothing stops the line before anything is asked of John or
   * changed. When every channel exists nothing more happens here, and the line is wired as it
   * always was. Otherwise the session's mailbox directory is established (mailboxDir), and
   * agent-mail is given it from then on: with the question asked once more of that directory,
   * with every creation, and, by the caller, with every step of the line, so that a channel is
   * made and wired where this session reads and nowhere else, whatever its settings say by then. Every dialog comes before any creation, and every answer is checked. A channel
   * cannot be removed again, so the first answer that is not a plain yes with a usable purpose
   * cancels the whole line: nothing is created and no subscription is changed (a line wired
   * without the topic John declined would drop the subscriptions it does not name, the one he
   * meant to type among them). The directory is established again before the first creation
   * and after the last, and the line stops if the session reads another by then. Each creation
   * is read back.
   *
   * Answers the lines that say what was created, to stand before the line's own notice, with
   * the directory that the steps of the line must name (null when none was needed); or, when the
   * line stops here, the whole notice as one string. NOTE is what that notice starts
   * with, and PLANNED the steps of the line, which it lists as not wired. Never rejects.
   */
  private async createMissing(
    name: string,
    status: MailStatus,
    channels: readonly string[],
    ask: Asker,
    note: readonly string[],
    planned: string,
    fresh: boolean,
  ): Promise<string | { created: string[]; dir: string | null }> {
    const plus = (list: readonly string[]): string => list.map((channel) => `+${channel}`).join(", ");
    const doctor = `\`agent-mail doctor ${name}\` in a shell says what is wrong with the mailbox and the settings in agent-mail's own words, and writes nothing`;
    /** The notice of a line that stops here with no subscription changed. */
    const stopped = (lines: readonly string[], created: readonly string[], next: string, noneCreated = created.length === 0): string =>
      [
        ...note,
        ...lines,
        ...(created.length > 0 ? ["created before it, and still there (a channel cannot be removed):", ...created] : []),
        noneCreated ? "wired: nothing. No channel was created, and no subscription was changed." : "wired: nothing. No subscription was changed.",
        `not wired: ${planned}`,
        next,
        this.details(),
      ].join("\n");

    const unsettledNotice = (unsettled: readonly string[]): string =>
      stopped(
        [`agent-mail: whether ${plus(unsettled)} ${unsettled.length === 1 ? "exists" : "exist"} could not be established: agent-mail gave no usable answer when it was asked. You were asked nothing.`],
        [],
        `next: ${AGAIN}. If it answers this again, ${doctor}.`,
      );
    // The channels whose existence is not known from the session's own subscriptions, asked
    // of the mailbox the session reads by its settings.
    // STATUS says which channels exist only when it was read just now (FRESH): after a refresh
    // that failed it is an old answer, and every topic of the line is asked about.
    const asked = channels.filter((channel) => {
      const known = status.channels.find((one) => one.name === channel);
      return !fresh || known === undefined || known.missing;
    });
    const candidates: string[] = [];
    let unsettled: string[] = [];
    for (const channel of asked) {
      const state = await this.channelState([], name, channel);
      if (this.stopped) return "agent-mail: stopped";
      // The first unclear answer ends the asking: no further channel is asked about (the
      // answer may be an older agent-mail's, whose every such question would publish a pin).
      if (state === "unknown") return unsettledNotice([channel]);
      if (state !== "there") candidates.push(channel);
    }
    if (unsettled.length > 0) return unsettledNotice(unsettled);
    // Every channel exists: no directory is needed, and the line is wired as it always was.
    if (candidates.length === 0) return { created: [], dir: null };

    // A creation must name its mailbox to agent-mail, so the directory is established now.
    const dir = await this.mailboxDir(name);
    if (this.stopped) return "agent-mail: stopped";
    if (dir === null) {
      return stopped(
        [
          `agent-mail: ${plus(candidates)} ${candidates.length === 1 ? "does" : "do"} not exist, and /mailbox did not offer to create ${candidates.length === 1 ? "it" : "them"}: ` +
            "the mailbox directory this session reads could not be established, and a creation must name it to agent-mail. You were asked nothing.",
        ],
        [],
        `next: ${doctor}. Put that right, then ${AGAIN}.`,
      );
    }
    const pin = [`--dir=${dir}`];
    // Asked once more, of that directory: what John is asked about is what the creation will find.
    const missing: string[] = [];
    const unnameable = new Set<string>();
    unsettled = [];
    for (const channel of candidates) {
      const state = await this.channelState(pin, name, channel);
      if (this.stopped) return "agent-mail: stopped";
      if (state === "unknown") return unsettledNotice([channel]);
      // A name agent-mail will not take is asked about as a missing channel is: its creation
      // then fails with agent-mail's own reason, before any subscription is touched.
      if (state === "refused") unnameable.add(channel);
      if (state === "missing" || state === "refused") missing.push(channel);
    }
    if (unsettled.length > 0) return unsettledNotice(unsettled);
    if (missing.length === 0) return { created: [], dir };

    // The dialogs: one confirmation and one purpose for each channel, until one is not given.
    const purposes = new Map<string, string>();
    for (const [index, channel] of missing.entries()) {
      const isDefault = channel === status.defaultChannel;
      let why: string | null = null;
      try {
        const confirmed = await ask.confirm(
          `Create the channel +${channel}?`,
          `agent-mail has no channel +${channel}${isDefault ? ", the default channel, which every /mailbox line subscribes to" : ""}. ` +
            "A channel that is created is seen by every session on every Mailbox host, and no command removes or renames one. " +
            "Decline if the name is mistyped: nothing is created then, and no subscription is changed.",
        );
        if (this.stopped) return "agent-mail: stopped";
        if (confirmed !== true) why = "you declined, or dismissed the dialog";
        else {
          const typed = await ask.input(`Purpose of +${channel}: one line, at most ${PURPOSE_MAX} characters. Empty, or Esc, creates nothing.`, "what the channel is for");
          if (this.stopped) return "agent-mail: stopped";
          const text = typeof typed === "string" ? oneLine(typed) : "";
          const length = [...text].length;
          if (typeof typed !== "string") why = "the dialog for its purpose was dismissed";
          else if (text === "") why = "the purpose was empty";
          else if (length > PURPOSE_MAX) why = `the purpose is ${length} characters, and agent-mail allows ${PURPOSE_MAX}`;
          else purposes.set(channel, text);
        }
      } catch (error) {
        // Said in the notice itself: no run of agent-mail failed, so the light stays as it is.
        why = `its dialog could not be shown (${errorKind(error)})`;
      }
      if (this.stopped) return "agent-mail: stopped";
      if (why === null) continue;
      const confirmed = [...purposes.keys()];
      const unasked = missing.slice(index + 1);
      return stopped(
        [
          `agent-mail: +${channel} does not exist and was not created: ${why}.`,
          ...(confirmed.length > 0 ? [`agent-mail: not created either, though you confirmed ${confirmed.length === 1 ? "it" : "them"}: ${plus(confirmed)}. The line was cancelled before anything was created.`] : []),
          ...(unasked.length > 0 ? [`agent-mail: not asked about, and not created: ${plus(unasked)}.`] : []),
        ],
        [],
        `next: run the same /mailbox line again to be asked again, or leave +${channel} out of the line. To make the channel yourself: ${byHand(name, channel)}.`,
      );
    }

    // The dialogs can stay open for as long as John likes. If the session reads another mailbox
    // by now, what he confirmed was asked of the wrong one: nothing is created.
    const moved = (): string =>
      "the mailbox directory this session reads is not the one it read when the line was typed (agent-mail's settings changed meanwhile), or it can no longer be established, or agent-mail is no longer one of 2.5 or later";
    if ((await this.mailboxDir(name)) !== dir) {
      if (this.stopped) return "agent-mail: stopped";
      return stopped([`agent-mail: ${plus(missing)} ${missing.length === 1 ? "was" : "were"} not created, though you confirmed ${missing.length === 1 ? "it" : "them"}: ${moved()}.`], [], `next: ${AGAIN}; you are asked again.`);
    }
    if (this.stopped) return "agent-mail: stopped";

    // The creations: each channel in that directory, with the purpose as John typed it, as one argument and through no shell.
    const created: string[] = [];
    const order = [...purposes.keys()];
    for (const [index, channel] of order.entries()) {
      const purpose = purposes.get(channel) as string;
      // Before each creation after the first, too: the directory and agent-mail's version are established again.
      if (index > 0 && (await this.mailboxDir(name)) !== dir) {
        if (this.stopped) return "agent-mail: stopped";
        const rest = order.slice(index);
        return stopped([`agent-mail: ${plus(rest)} ${rest.length === 1 ? "was" : "were"} not created, though you confirmed ${rest.length === 1 ? "it" : "them"}: ${moved()}.`], created, `next: ${AGAIN}; you are asked again.`);
      }
      if (this.stopped) return "agent-mail: stopped";
      let result: RunResult;
      let thrown: string | null = null;
      try {
        result = await this.deps.run([...pin, "channel", "create", channel, `--purpose=${purpose}`]);
      } catch (error) {
        this.fail(error);
        thrown = errorKind(error);
        result = { code: null, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false, aborted: false, spawnError: null };
      }
      if (this.stopped) return "agent-mail: stopped";
      // A failed run is no proof that nothing was made, and an accepted one is no proof that
      // the channel is there: either way it is read back, from the same directory.
      const state = await this.channelState(pin, name, channel);
      if (this.stopped) return "agent-mail: stopped";
      const accepted = thrown === null && result.code === 0;
      const refusal = parseRefusal(result.stderr, name, channel);
      if (accepted && state === "there") {
        created.push(`agent-mail: created +${channel}, with the purpose: ${purpose}`);
        continue;
      }
      if (!accepted && refusal.kind === "exists" && state === "there") {
        created.push(`agent-mail: +${channel} exists already (another session may have made it meanwhile), so it was not created here, and your purpose for it was not used.`);
        continue;
      }
      const shows =
        state === "there"
          ? `the mailbox shows +${channel} all the same: it exists now.`
          : state === "missing"
            ? `the mailbox does not show +${channel}: it was not created.`
            : state === "refused" || unnameable.has(channel)
              ? `agent-mail does not take ${channel} as a channel's name, so there is no such channel.`
              : `whether +${channel} exists now is not known: agent-mail did not say afterwards.`;
      const lines = accepted
        ? [
            `agent-mail: channel create +${channel} was accepted, but the mailbox does not show the channel afterwards; the wiring stopped there.`,
            `why: ${state === "missing" ? "the channel is not in the mailbox: it has gone again, or agent-mail did not make it" : "agent-mail did not say afterwards whether the channel is there"}`,
          ]
        : [`agent-mail: channel create +${channel} failed; the wiring stopped there.`, `why: ${stepReason(result, refusal, name, channel, "unknown", thrown)}`, shows];
      const after = order.slice(index + 1);
      const next = accepted
        ? `next: ${doctor}. Put that right, then ${AGAIN}.`
        : state === "there"
          ? `next: ${AGAIN}; +${channel} is wired then without a question.`
          : nextStep(result, refusal, name, channel, "unknown", thrown);
      return stopped([...lines, ...(after.length > 0 ? [`not created: ${plus(after)}, which you confirmed; the same /mailbox line asks about ${after.length === 1 ? "it" : "them"} again.`] : [])], created, next, false);
    }
    // The subscriptions that follow are the session's own, by its name. They must reach the mailbox the channels were made in.
    if (created.length > 0 && (await this.mailboxDir(name)) !== dir) {
      if (this.stopped) return "agent-mail: stopped";
      return stopped([`agent-mail: the line was not wired after the creation: ${moved()}.`], created, `next: ${AGAIN}.`);
    }
    return { created, dir };
  }

  /**
   * Give this session the mailbox name NAME, which agent-mail found no name for: refused when
   * agent-mail refuses the name, or when another session on this host reads it. A refusal is the
   * text to show; otherwise the lines to put before the join's own.
   */
  private async bind(name: string): Promise<string | string[]> {
    const said = this.problem;
    const shown = cleanText(name, 64);
    const result = await this.deps.run(["taken", name, "--parent", String(this.deps.pid)]);
    if (this.stopped) return "agent-mail: stopped";
    const parsed = result.spawnError || result.timedOut || result.truncated ? null : parseTaken(result.stdout);
    if (parsed === null || parsed.kind === "invalid") {
      const why = result.code === 2 ? "naming a session with /mailbox needs agent-mail 2.6 or later" : describeFailure(result, null);
      return `agent-mail: ${shown} was not bound (${why}). Nothing was changed.`;
    }
    if (parsed.kind === "lock_file") {
      return [
        `agent-mail: ${shown} was not bound: agent-mail could not open ${shown}'s reader lock file (a fault of the file or its directory; nothing says that another session reads ${shown}). Nothing was changed.`,
        `next: ${RUNTIME}. Put that right, then run /mailbox ${shown} again; the name itself is not at fault.`,
      ].join("\n");
    }
    if (parsed.kind === "error") {
      // Only a refusal of the name itself is answered with "choose another name".
      if (parsed.error === "invalid_name" || parsed.error === "reserved_name") {
        return `agent-mail: ${shown} cannot be this session's mailbox name: ${parsed.problem}. Nothing was changed.\n${NAME_HINT}`;
      }
      const lines = [`agent-mail: ${shown} was not bound: ${parsed.problem}. Nothing was changed.`];
      if (parsed.error === "unsafe_runtime_dir") lines.push(`next: ${RUNTIME}. Put that right, then run /mailbox ${shown} again.`);
      return lines.join("\n");
    }
    if (parsed.kind === "taken" && parsed.by !== "host") {
      return `agent-mail: ${shown} is in use: ${parsed.why}. Nothing was changed; give this session another name.`;
    }
    this.deps.bindName(name);
    this.bound = name;
    await this.probe();
    if (this.stopped) return "agent-mail: stopped";
    if (this.mode !== "full" || this.name !== name) {
      this.deps.bindName(null);
      this.bound = null;
      const now = this.details();
      if (this.mode === "inactive") this.problem = said;
      return `agent-mail: ${shown} was not bound; nothing was changed\n${now}`;
    }
    try {
      this.deps.storeName(name);
    } catch (error) {
      this.fail(error);
    }
    const lines = [`agent-mail: this session's mailbox name is now ${name}; this Pi session keeps it across a reload, a resume and a restart.`];
    if (parsed.kind === "taken") lines.push(`agent-mail: note: ${parsed.why}. If a session there still reads ${name}, give this one another name.`);
    if (this.serverSeen) lines.push("agent-mail: this session's agent-mail server started before it had a name: run /reload so that it sends as " + name + ".");
    return lines;
  }

  /** Whose the reader lock that REFUSAL names is (see Holder). Never rejects. */
  private async holderOf(refusal: Refusal): Promise<Holder> {
    if (refusal.kind !== "lock_held" || refusal.pid === null) return "unknown";
    try {
      const own = await this.deps.startedByPi(refusal.pid);
      return own === null ? "unknown" : own ? "own" : "other";
    } catch (error) {
      this.fail(error);
      return "unknown";
    }
  }

  /**
   * Before agent-mail 2.6, with the name's reader lock held by this session's own agent-mail
   * server (HOLDER "own") or by a process that could not be identified ("unknown"): ask the agent
   * to finish the steps LEFT through that server, which is in Pi for some minutes after the
   * agent's last mail tool call. HEAD is the notice so far: the step that failed, why, and what
   * the mailbox has of the steps before it; NOW is the mailbox as read after the failure, or
   * null when it could not be read. Every step that is left is a call still to be made, and the
   * notice says apart from that which of them the mailbox already shows as the line asks. It
   * says that the server holds the lock only when that was established.
   */
  private handOver(name: string, head: readonly string[], left: readonly JoinStep[], now: MailStatus | null, refusal: Refusal, holder: Holder): string {
    const calls = left.map((step) => step.call);
    const steps = left.map(pendingLabel).join(", ");
    const held = now === null ? [] : left.filter((one) => stepHolds(now, one));
    const open = now === null ? [] : left.filter((one) => !stepHolds(now, one));
    const effect =
      now === null
        ? ["not checked: agent-mail did not answer afterwards, so which of these are in effect already is not known; /mail shows the subscriptions once it answers."]
        : [
            ...(held.length > 0 ? [`in effect already, as the mailbox shows: ${held.map(pendingLabel).join(", ")}`] : []),
            ...(open.length > 0 ? [`not in effect yet: ${open.map(pendingLabel).join(", ")}`] : []),
          ];
    const pid = refusal.kind === "lock_held" ? refusal.pid : null;
    const own = holder === "own";
    const server = own ? "this session's own agent-mail server, which holds the lock" : "this session's own agent-mail server, which most likely holds the lock, though that was not confirmed";
    const note = own
      ? "the server lets go some minutes after the agent's last mail call; /mailbox then wires the line itself."
      : pid !== null
        ? `\`ps -p ${pid} -o pid,ppid,lstart,command\` in a shell shows the holder: if it is another reader of ${name} (an \`agent-mail read\` or \`watch\` in a shell, or a second session with this name), nothing here can wire the line until that one is stopped.`
        : `if /mailbox keeps answering this, another reader of ${name} may hold the lock (an \`agent-mail read\` or \`watch\` in a shell, or a second session with this name): stop that one, then run the same /mailbox line again.`;
    const hint = toolsHint(this.deps.toolNames());
    if (hint === null) {
      return [...head, `calls not made: ${steps}. No agent-mail tool is in reach to ask ${server} to make them; try /mailbox again in a few minutes.`, ...effect, note, this.details()].join("\n");
    }
    if (!this.deps.isIdle()) {
      return [...head, `calls not made: ${steps}. Pi is busy, so the agent was not asked to make them through ${server}; run /mailbox again when the agent has settled.`, ...effect, note].join("\n");
    }
    const text =
      `agent-mail: John ran /mailbox for ${name}. ${own ? "This session's own agent-mail server holds the mailbox lock" : "A process holds this session's mailbox lock, most likely its own agent-mail server"}, so finish the wiring through it. ` +
      `With ${hint}, make exactly these calls in this order and nothing else, then say in one line what each answered: ` +
      calls.map((call, index) => `${index + 1}. ${call}`).join("; ") +
      ". If one is refused, stop there and say what it said.";
    try {
      this.deps.sendWake(text, { display: true, details: { name, direct: 0, channel: 0, digest: "" } });
    } catch (error) {
      this.fail(error);
      return [...head, `calls not made: ${steps}. The agent could not be asked to make them through ${server}; try /mailbox again in a few minutes.`, ...effect, note].join("\n");
    }
    return [
      ...head,
      `asked of the agent: ${steps} (${calls.length} ${calls.length === 1 ? "call" : "calls"}, through ${server}); its answer says what each call did, and /mail shows the result.`,
      ...effect,
      note,
    ].join("\n");
  }

  private everyState(): string {
    return this.channelEveryMs === null
      ? "agent-mail: channel posts wake this session as soon as they ring (the default). Direct mail always does."
      : `agent-mail: channel posts wake this session at most once every ${everyText(this.channelEveryMs)}; direct mail still wakes it at once. /mailbox-check default restores the default.`;
  }

  /** /mailbox-check [TIME | default]: this session's interval between wakes for channel posts; never rejects. */
  async mailboxCheck(args: string): Promise<string> {
    try {
      if (this.stopped) return "agent-mail: stopped";
      return await this.every(args.trim().toLowerCase());
    } catch (error) {
      this.fail(error);
      return `agent-mail: /mailbox-check failed: ${errorKind(error)}`;
    }
  }

  private async every(arg: string): Promise<string> {
    if (arg === "") return this.everyState();
    const reset = arg === "default";
    const ms = reset ? null : parseEvery(arg);
    if (!reset && ms === null) return EVERY_USAGE;
    this.channelEveryMs = ms;
    this.heldUntil = 0;
    // A wait armed under the old interval no longer holds: ask again what rings.
    if (this.cooldownTimer !== null) this.deps.clearTimeout(this.cooldownTimer);
    this.cooldownTimer = null;
    this.render();
    if (this.deferred && this.wakeOn && this.name !== null && (this.mode === "full" || this.mode === "legacy")) await this.recheck();
    return this.everyState();
  }

  private async commandOnce(args: string): Promise<string> {
    if (this.stopped) return "agent-mail: stopped";
    switch (args.trim().toLowerCase()) {
      case "":
      case "status":
        await this.refresh();
        return this.details();
      case "check":
        return this.check();
      case "pause":
        this.wakeOn = false;
        this.deferred = false;
        this.heldUntil = 0;
        if (this.cooldownTimer !== null) this.deps.clearTimeout(this.cooldownTimer);
        this.cooldownTimer = null;
        this.render();
        return "agent-mail: automatic wakes paused; /mail resume turns them back on";
      case "resume":
        this.wakeOn = true;
        this.render();
        if (this.name !== null && (this.mode === "full" || this.mode === "legacy")) {
          this.deferred = true;
          await this.recheck();
        }
        return "agent-mail: automatic wakes on";
      case "restart":
        return this.restart();
      default:
        return USAGE;
    }
  }

  private async check(): Promise<string> {
    if (this.mode === "inactive" && this.allowed) await this.probeBound();
    else await this.refresh();
    if (this.stopped) return "agent-mail: stopped";
    if ((this.mode !== "full" && this.mode !== "legacy") || this.name === null) return this.details();
    if (this.native) {
      const outcome = await this.deliver();
      if (this.stopped) return "agent-mail: stopped";
      switch (outcome) {
        case "delivered":
          return "agent-mail: delivered the waiting mail into the session";
        case "empty":
          return `agent-mail: nothing to deliver now\n${this.details()}`;
        case "busy":
          return "agent-mail: Pi is busy, so the mail is delivered when it settles, or with the next turn";
        default:
          return `agent-mail: the delivery failed\n${this.details()}`;
      }
    }
    const ring = await this.contextRing();
    if (this.stopped) return "agent-mail: stopped";
    if (ring === "failed") return `agent-mail: the check failed\n${this.details()}`;
    if (ring === null) return `agent-mail: nothing rings now\n${this.details()}`;
    if (!this.deps.isIdle()) {
      this.deferred = true;
      return "agent-mail: mail waits; Pi is busy, so the agent is woken when it settles";
    }
    if (!this.wake(ring)) return `agent-mail: mail waits, but the wake failed\n${this.details()}`;
    return `agent-mail: woke the agent (${ring.direct} direct, ${ring.channel} channel waiting)`;
  }

  private async restart(): Promise<string> {
    if (this.mode === "full" || this.mode === "legacy") {
      if (this.bell) return "agent-mail: the doorbell is already running";
      this.startBell();
      this.render();
      return "agent-mail: doorbell started";
    }
    if (this.allowed) await this.probeBound();
    return this.details();
  }
}
