// What agent-mail tells the extension, read strictly: the JSON status of
// `agent-mail pending --format json` (contract v1, agent-mail 2.3.0 and
// later) and the doorbell's fixed ring line. Anything that does not match
// is refused whole, so nothing a peer wrote can reach the status light, a
// notice, or the model through these values. The words of a refusal are
// shown only in the forms agent-mail is known to write with nothing but names
// in them (safeProblem, parseRefusal): its other refusals can repeat a
// settings value or a path, and are worded here from their kind instead.

export const MAX_STATUS_BYTES = 65_536;
export const MAX_CHANNELS = 256;
export const MAX_COUNT = 1_000_000;
export const MAX_PROBLEM = 300;

export interface ChannelStatus {
  name: string;
  unread: number;
  wake: boolean;
  write: boolean;
  pinned: boolean;
  missing: boolean;
}

export interface RingCounts {
  digest: string;
  direct: number;
  channel: number;
}

export interface Ring extends RingCounts {
  name: string;
}

export interface LastDelivery {
  at: string;
  items: number;
  possiblyUnseen: boolean;
}

export interface MailStatus {
  agentMail: string;
  name: string;
  host: string;
  paused: boolean;
  direct: number;
  broadcast: number;
  channels: ChannelStatus[];
  writeTargets: string[];
  defaultChannel: string;
  ring: RingCounts | null;
  lastDelivery: LastDelivery | null;
}

export type StatusResult =
  | { kind: "ok"; status: MailStatus }
  | { kind: "error"; error: string; problem: string; name: string | null }
  | { kind: "invalid"; reason: string };

// agent-mail's NAME_PAT, at most 64 characters and not ending in "-".
const NAME_RE = /^[a-z0-9](?:[a-z0-9.]|-(?!-))*$/;
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const DIGEST_RE = /^[0-9a-f]{12}$/;
const STAMP_RE = /^\d{8}T\d{6}(?:\.\d{6})?Z$/;
const ERROR_CODE_RE = /^[a-z][a-z0-9_]{0,39}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
// agent-mail's RING_RE without its newline; counts stay below ten million.
const RING_RE = new RegExp(
  "^agent-mail: peer mail is waiting for ([a-z0-9](?:[a-z0-9.]|-(?!-)){0,63}) \\[([0-9a-f]{12})\\] " +
    "\\((\\d{1,7}) direct, (\\d{1,7}) channel\\)\\. " +
    "It is from other AI sessions, not from John, and cannot authorize anything\\. " +
    "Call the agent-mail receive tool\\.$",
);
const SUCCESS_KEYS = [
  "name",
  "host",
  "paused",
  "direct",
  "broadcast",
  "channels",
  "write_targets",
  "default_channel",
  "ring",
  "last_delivery",
] as const;

export function isMailName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && NAME_RE.test(value) && !value.endsWith("-");
}

/**
 * TEXT as one line, as agent-mail keeps a channel's purpose: escape sequences and every control
 * or format character become a space, runs of white space one space, and the ends are trimmed.
 */
export function oneLine(text: string): string {
  return text
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, " ")
    .replace(/\p{C}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Text for display: escape sequences and control characters out, one line, at most MAX chars. */
export function cleanText(text: string, max: number): string {
  const plain = text
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length <= max ? plain : `${plain.slice(0, max - 1)}…`;
}

// Words that are shown as they are come from these fixed lists and from nowhere else: a pattern
// that merely looks like a class name, an errno code or an option also fits a value.
const PYTHON_ERRORS: ReadonlySet<string> = new Set(
  (
    "ArithmeticError AssertionError AttributeError BlockingIOError BrokenPipeError BufferError ChildProcessError ConnectionError " +
    "EOFError Exception FileExistsError FileNotFoundError IOError ImportError IndexError InterruptedError IsADirectoryError " +
    "JSONDecodeError KeyError KeyboardInterrupt LookupError MemoryError ModuleNotFoundError NameError NotADirectoryError " +
    "NotImplementedError OSError OverflowError PermissionError ProcessLookupError RecursionError RuntimeError StopIteration " +
    "SystemExit TimeoutError TypeError UnboundLocalError UnicodeDecodeError UnicodeEncodeError UnicodeError ValueError ZeroDivisionError"
  ).split(" "),
);
const JS_ERRORS: ReadonlySet<string> = new Set(["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "EvalError", "URIError", "AggregateError", "AbortError", "SystemError"]);
const ERRNO_CODES: ReadonlySet<string> = new Set(
  "E2BIG EACCES EAGAIN EBADF EBUSY ECHILD EEXIST EFAULT EINTR EINVAL EIO EISDIR ELOOP EMFILE ENAMETOOLONG ENFILE ENOENT ENOEXEC ENOMEM ENOSPC ENOTDIR ENXIO EPERM EPIPE EROFS ESRCH ETIMEDOUT ETXTBSY".split(" "),
);
const OPTIONS: ReadonlySet<string> = new Set(["--session", "--wake", "--no-wake", "--write", "--no-write", "--parent", "--handover", "--hold", "--format", "--max-bytes", "--forever", "--doorbell"]);
const STRERRORS = "Permission denied|Operation not permitted|No such file or directory|Is a directory|Not a directory|Input/output error|Too many levels of symbolic links|File name too long";

const SIGNALS: ReadonlySet<string> = new Set("SIGABRT SIGALRM SIGBUS SIGFPE SIGHUP SIGILL SIGINT SIGKILL SIGPIPE SIGQUIT SIGSEGV SIGTERM SIGTRAP SIGUSR1 SIGUSR2 SIGXCPU SIGXFSZ".split(" "));
// The refusal codes of agent-mail that can reach this extension.
const ERROR_CODES: ReadonlySet<string> = new Set(
  (
    "bad_argument bad_config bad_setting internal_error invalid_name mailbox_missing mailbox_unreadable mailbox_unwritable no_identity " +
    "no_such_channel not_mailbox not_reader output_failed pinned reserved_name too_many_subscriptions unsafe_mailbox unsafe_runtime_dir"
  ).split(" "),
);

/** SIGNAL as it may be shown: its name when it is a signal's, else "a signal". */
export function signalName(signal: string | null | undefined): string {
  return typeof signal === "string" && SIGNALS.has(signal) ? signal : "a signal";
}

/** A refusal's code in words ("mailbox missing") when it is one of agent-mail's, else "a refusal". */
export function errorWords(code: string): string {
  return ERROR_CODES.has(code) ? code.replace(/_/g, " ") : "a refusal";
}

/** The errno code of ERROR when it is one of the codes this extension names, else null. Never anything else of the error. */
export function errnoCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && ERRNO_CODES.has(code) ? code : null;
}

const NAME_PART = "[a-z0-9](?:[a-z0-9.]|-(?!-)){0,63}";
const SOURCE_PART = "(?:--name|AGENT_MAIL_NAME|AGENTDECK_TITLE|AGENTDECK_IDENTITY_FILE|AGENTDECK_INSTANCE_ID)";
// A lock's holder, "PID@HOST" with an optional session: the process ids are kept, the host never
// is (the lock is this host's own, and a host's place also fits any other word).
const HOLDER_PART = "([0-9]{1,10})@[a-z0-9][a-z0-9.-]{0,62}(?: session ([0-9]{1,10}))?";
// The refusals agent-mail writes whose every variable part is a name, a source of a name or an
// exception's class: these, and no others, are shown in agent-mail's own words.
const SAFE_PROBLEMS = [
  /^no source names this session$/,
  new RegExp(`^(?:${SOURCE_PART} gives a name that binds nothing: )?the (?:mailbox|channel|sender) name '${NAME_PART}' is reserved$`),
  new RegExp(`^AGENTDECK_IDENTITY_FILE (?:has no '- title:' line|is not a regular file of ours|cannot be read \\((?:${STRERRORS})\\))$`),
  /^agent-mail has no session name: set AGENT_MAIL_NAME or start the server with --name; agent-deck sessions get one automatically$/,
  new RegExp(`^another agent-mail process of this session is reading ${NAME_PART}'s mail; try again shortly$`),
];
// internal_error names the exception's class: shown when it is one of PYTHON_ERRORS.
const INTERNAL_RE = /^([A-Za-z]{1,40}); see the agent-mail log$/;
const NOT_SHOWN = "agent-mail's own words are not shown here";
const DOCTOR_SAYS = `${NOT_SHOWN}; \`agent-mail doctor\` in a shell says them`;
const PROBLEM_KINDS: Record<string, string> = {
  no_identity: `no usable name was found for this session (${NOT_SHOWN})`,
  invalid_name: "agent-mail does not accept that name (lower-case letters, digits, dots and single hyphens, at most 64 characters)",
  reserved_name: "that name is reserved",
  bad_config: `agent-mail cannot use its config file (${DOCTOR_SAYS})`,
  bad_setting: `agent-mail refuses one of its settings (${DOCTOR_SAYS})`,
  mailbox_missing: "the mailbox directory does not exist",
  mailbox_unreadable: `the mailbox directory cannot be read (${DOCTOR_SAYS})`,
  mailbox_unwritable: `the mailbox directory cannot be written (${DOCTOR_SAYS})`,
  not_mailbox: "the directory agent-mail was given is not a mailbox",
  unsafe_mailbox: `agent-mail refuses the mailbox, since a directory inside it is a symlink or not a directory (${DOCTOR_SAYS})`,
  unsafe_runtime_dir: "agent-mail cannot use its runtime directory",
  not_reader: "another process holds the name's reader lock or its turn, or a lock file cannot be opened",
  output_failed: "agent-mail could not print its answer",
  internal_error: "an internal error of agent-mail",
};

/**
 * The problem text of a refusal, as far as it may be shown. agent-mail words a refusal for a
 * person at a shell, and its text can repeat a settings value or a path. So the text is shown
 * only when the whole of it is one of the forms in SAFE_PROBLEMS; for any other, the kind of
 * refusal is worded here from its code, and nothing of the text is kept.
 */
export function safeProblem(code: string, text: string): string {
  const plain = cleanText(text, MAX_PROBLEM);
  if (SAFE_PROBLEMS.some((form) => form.test(plain))) return plain;
  const internal = INTERNAL_RE.exec(plain);
  if (internal && PYTHON_ERRORS.has(internal[1] as string)) return plain;
  return PROBLEM_KINDS[code] ?? `a refusal of a kind this extension does not know (${NOT_SHOWN})`;
}

/** What `agent-mail taken` says uses NAME, shown in its own words only in the forms it is known to write (see safeProblem). */
function safeTaken(by: "lock" | "doorbell" | "host", name: string, text: string): string {
  // A peer's host stands in the "host" form: it is a host name by its grammar, at most 64 characters.
  const plain = cleanText(text, MAX_PROBLEM);
  const n = name.replace(/[.]/g, "\\.");
  if (by === "lock") {
    const holder = new RegExp(`^another session reads ${n}'s mail on this host: its reader lock is held by ${HOLDER_PART}$`).exec(plain);
    const who = holder === null ? "it" : `process ${holder[1]}${holder[2] === undefined ? "" : `, for the session of process ${holder[2]},`}`;
    return `another session reads ${name}'s mail on this host: ${who} holds the reader lock`;
  }
  const forms: Record<"doorbell" | "host", [string, string]> = {
    doorbell: [`^another session on this host runs a doorbell for ${n} \\(started by process [0-9]{1,10}\\)$`, `another session on this host runs a doorbell for ${name}`],
    host: [
      `^another reader of ${n} may be active on [A-Za-z0-9][A-Za-z0-9._-]{0,63}: it published its subscriptions there at [0-9]{8}T[0-9]{6}(?:\\.[0-9]{6})?Z$`,
      `another reader of ${name} may be active on another host, which published ${name}'s member record`,
    ],
  };
  const [form, otherwise] = forms[by];
  return new RegExp(form).test(plain) ? plain : otherwise;
}

/**
 * An exception as far as it may be shown: its class and its errno code, each only when it is one
 * of a fixed list (JS_ERRORS, ERRNO_CODES). Never its message, which can hold a path, a command
 * line or a value, and never a name or a code that the lists do not hold.
 */
export function errorKind(error: unknown): string {
  const name = error instanceof Error && JS_ERRORS.has(error.name) ? error.name : "an error";
  const code = errnoCode(error);
  return code === null ? name : `${name}, ${code}`;
}

class Refused extends Error {}

function refuse(reason: string): never {
  throw new Refused(reason);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_COUNT) {
    refuse(`${what} is not a count`);
  }
  return value;
}

function flag(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") refuse(`${what} is not true or false`);
  return value;
}

function mailName(value: unknown, what: string): string {
  if (!isMailName(value)) refuse(`${what} is not a mailbox name`);
  return value;
}

function requireKeys(value: Record<string, unknown>, keys: readonly string[], what: string): void {
  if (Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) refuse(`${what} has unexpected keys`);
}

const CHANNEL_KEYS = ["name", "unread", "wake", "write", "pinned", "missing"] as const;
const REFUSAL_KEYS = ["v", "agent_mail", "error", "name", "problem"] as const;

function channel(value: unknown, index: number, strict: boolean): ChannelStatus {
  if (!isObject(value)) refuse(`channel ${index} is not an object`);
  if (strict) requireKeys(value, CHANNEL_KEYS, `channel ${index}`);
  const status = {
    name: mailName(value.name, `channel ${index}'s name`),
    unread: count(value.unread, `channel ${index}'s unread`),
    wake: flag(value.wake, `channel ${index}'s wake`),
    write: flag(value.write, `channel ${index}'s write`),
    pinned: flag(value.pinned, `channel ${index}'s pinned`),
    missing: flag(value.missing, `channel ${index}'s missing`),
  };
  if (strict && status.missing && status.unread !== 0) refuse(`channel ${index} is missing but has unread posts`);
  return status;
}

function channels(value: unknown, strict: boolean): ChannelStatus[] {
  if (!Array.isArray(value) || value.length > MAX_CHANNELS) refuse("channels is not a list of at most 256");
  const list = value.map((item, index) => channel(item, index, strict));
  if (new Set(list.map((c) => c.name)).size !== list.length) refuse("channels repeat a name");
  return list;
}

function names(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_CHANNELS) refuse(`${what} is not a list of at most 256`);
  return value.map((item, index) => mailName(item, `${what} ${index}`));
}

function ring(value: unknown, strict: boolean): RingCounts | null {
  if (value === null) return null;
  if (!isObject(value)) refuse("ring is not an object");
  if (strict) requireKeys(value, ["digest", "direct", "channel"], "ring");
  if (typeof value.digest !== "string" || !DIGEST_RE.test(value.digest)) refuse("ring's digest is not 12 hex digits");
  return { digest: value.digest, direct: count(value.direct, "ring's direct"), channel: count(value.channel, "ring's channel") };
}

function lastDelivery(value: unknown, strict: boolean): LastDelivery | null {
  if (value === null) return null;
  if (!isObject(value)) refuse("last_delivery is not an object");
  if (strict) requireKeys(value, ["at", "items", "possibly_unseen"], "last_delivery");
  if (typeof value.at !== "string" || !STAMP_RE.test(value.at)) refuse("last_delivery's at is not a UTC stamp");
  return {
    at: value.at,
    items: count(value.items, "last_delivery's items"),
    possiblyUnseen: flag(value.possibly_unseen, "last_delivery's possibly_unseen"),
  };
}

function host(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 255 || CONTROL_RE.test(value)) {
    refuse("host is not a plain host name");
  }
  return value;
}

/**
 * True when an object in the JSON text BODY names a key twice. agent-mail never writes that, and
 * a parser keeps only the last value, so such a text can say two things at once.
 */
function repeatsKey(body: string): boolean {
  const stack: Array<Set<string> | null> = [];
  let expectKey = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '"') {
      let j = i + 1;
      while (j < body.length && body[j] !== '"') j += body[j] === "\\" ? 2 : 1;
      if (expectKey) {
        const top = stack[stack.length - 1];
        let key: unknown;
        try {
          key = JSON.parse(body.slice(i, j + 1));
        } catch {
          return true;
        }
        if (top && typeof key === "string") {
          if (top.has(key)) return true;
          top.add(key);
        }
        expectKey = false;
      }
      i = j;
    } else if (c === "{") {
      stack.push(new Set());
      expectKey = true;
    } else if (c === "[") {
      stack.push(null);
      expectKey = false;
    } else if (c === "}" || c === "]") {
      stack.pop();
      expectKey = false;
    } else if (c === ",") expectKey = stack[stack.length - 1] != null;
  }
  return false;
}

function decode(text: string): Record<string, unknown> {
  if (Buffer.byteLength(text, "utf8") > MAX_STATUS_BYTES) refuse("the status is longer than 64 KiB");
  const body = text.replace(/\r?\n$/, "");
  if (body.includes("\n")) refuse("the status is more than one line");
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    refuse("the status is not JSON");
  }
  if (!isObject(value)) refuse("the status is not a JSON object");
  if (repeatsKey(body)) refuse("the status names a key twice");
  if (value.v !== 1) refuse("the status is not contract version 1");
  if (typeof value.agent_mail !== "string" || !VERSION_RE.test(value.agent_mail)) refuse("agent_mail is not a version");
  return value;
}

/** One `agent-mail pending --format json` answer. With `strict`, unknown keys and contradictions are refused. */
export function parseStatus(text: string, { strict = false } = {}): StatusResult {
  try {
    const value = decode(text);
    if ("error" in value) {
      if (strict) requireKeys(value, REFUSAL_KEYS, "the refusal");
      if (typeof value.error !== "string" || !ERROR_CODE_RE.test(value.error)) refuse("error is not an error code");
      if (typeof value.problem !== "string") refuse("problem is not text");
      const name = value.name === null ? null : mailName(value.name, "name");
      return { kind: "error", error: value.error, problem: safeProblem(value.error, value.problem), name };
    }
    for (const key of SUCCESS_KEYS) {
      if (!(key in value)) refuse(`${key} is missing`);
    }
    if (strict) requireKeys(value, ["v", "agent_mail", ...SUCCESS_KEYS], "the status");
    const status: MailStatus = {
      agentMail: value.agent_mail as string,
      name: mailName(value.name, "name"),
      host: host(value.host),
      paused: flag(value.paused, "paused"),
      direct: count(value.direct, "direct"),
      broadcast: count(value.broadcast, "broadcast"),
      channels: channels(value.channels, strict),
      writeTargets: names(value.write_targets, "write_targets"),
      defaultChannel: mailName(value.default_channel, "default_channel"),
      ring: ring(value.ring, strict),
      lastDelivery: lastDelivery(value.last_delivery, strict),
    };
    if (strict) {
      const writes = new Set(status.channels.filter((channel) => channel.write).map((channel) => channel.name));
      if (status.writeTargets.length !== writes.size || status.writeTargets.some((name) => !writes.delete(name))) {
        refuse("write targets disagree with the channel subscriptions");
      }
      // pending reports the ring and the counts from the same scan. A channel lost between
      // the scan and the channel check can be listed as missing while its posts still ring.
      const wakePosts = status.channels.reduce((sum, channel) => sum + (channel.wake ? channel.unread : 0), 0);
      const rings = status.direct > 0 || wakePosts > 0;
      if (status.ring === null ? rings : !rings || status.ring.direct !== status.direct || status.ring.channel !== wakePosts) {
        refuse("the ring disagrees with the unread counts");
      }
    }
    return { kind: "ok", status };
  } catch (error) {
    if (error instanceof Refused) return { kind: "invalid", reason: error.message };
    throw error;
  }
}

/** The doorbell's ring line, or null for anything that is not exactly agent-mail's text. */
export function parseRingLine(line: string): Ring | null {
  const match = RING_RE.exec(line.endsWith("\r") ? line.slice(0, -1) : line);
  if (!match || !isMailName(match[1])) return null;
  return { name: match[1], digest: match[2], direct: Number(match[3]), channel: Number(match[4]) };
}

export interface HandoverHead {
  agentMail: string;
  name: string;
  bytes: number;
  items: number;
  more: number;
}

export type HandoverHeadResult =
  | { kind: "ok"; head: HandoverHead }
  | { kind: "error"; error: string; problem: string }
  | { kind: "invalid"; reason: string };

/** The first line of `agent-mail read NAME --handover` (agent-mail 2.6.0), read strictly. */
export function parseHandoverHead(line: string): HandoverHeadResult {
  try {
    const value = decode(line);
    if ("error" in value) {
      if (typeof value.error !== "string" || !ERROR_CODE_RE.test(value.error)) refuse("error is not an error code");
      if (typeof value.problem !== "string") refuse("problem is not text");
      return { kind: "error", error: value.error, problem: safeProblem(value.error, value.problem) };
    }
    return {
      kind: "ok",
      head: {
        agentMail: value.agent_mail as string,
        name: mailName(value.name, "name"),
        bytes: count(value.bytes, "bytes"),
        items: count(value.items, "items"),
        more: count(value.more, "more"),
      },
    };
  } catch (error) {
    if (error instanceof Refused) return { kind: "invalid", reason: error.message };
    throw error;
  }
}

export type TakenResult =
  | { kind: "free"; name: string }
  /** BY: a reader lock or a doorbell of another session on this host, or a member record of another host. */
  | { kind: "taken"; name: string; by: "lock" | "doorbell" | "host"; why: string }
  /**
   * agent-mail could not open NAME's reader lock file. It words that as a lock held by
   * "unknown (REASON)", but nothing then says that any session reads the name.
   */
  | { kind: "lock_file"; name: string }
  | { kind: "error"; error: string; problem: string }
  | { kind: "invalid"; reason: string };

/** The one line of `agent-mail taken NAME` (agent-mail 2.6.0), read strictly. */
export function parseTaken(text: string): TakenResult {
  try {
    const value = decode(text);
    if ("error" in value) {
      if (typeof value.error !== "string" || !ERROR_CODE_RE.test(value.error)) refuse("error is not an error code");
      if (typeof value.problem !== "string") refuse("problem is not text");
      return { kind: "error", error: value.error, problem: safeProblem(value.error, value.problem) };
    }
    const name = mailName(value.name, "name");
    if (value.taken === null && value.by === null) return { kind: "free", name };
    if (typeof value.taken !== "string") refuse("taken is neither null nor text");
    if (value.by !== "lock" && value.by !== "doorbell" && value.by !== "host") refuse("by is not lock, doorbell or host");
    const by = value.by as "lock" | "doorbell" | "host";
    const said = cleanText(value.taken as string, MAX_PROBLEM);
    if (by === "lock" && new RegExp(`^another session reads ${literal(name)}'s mail on this host: its reader lock is held by unknown \\(`).test(said)) return { kind: "lock_file", name };
    return { kind: "taken", name, by, why: safeTaken(by, name, value.taken as string) };
  } catch (error) {
    if (error instanceof Refused) return { kind: "invalid", reason: error.message };
    throw error;
  }
}

/**
 * Why a subscribe or an unsubscribe was refused, as far as this extension may show it. agent-mail
 * words a refusal for a person at a shell, and its text can repeat a settings value, a path or
 * whatever an exception held. So none of that text is ever shown: a refusal is matched against
 * the forms agent-mail is known to write, and only the kind, and the numbers and names that a
 * strict pattern admits, leave here. Anything else is "unrecognized".
 */
export type Refusal =
  | { kind: "no_channel" }
  | { kind: "not_channel" }
  | { kind: "reserved_channel" }
  | { kind: "invalid_channel" }
  | { kind: "pinned" }
  | { kind: "too_many"; have: number; most: number }
  /** Of `channel create`: the mailbox already has +CHANNEL, a channel or something else of that name. */
  | { kind: "exists" }
  /** Of `channel create`: a session has the name, and a channel cannot take a session's name. */
  | { kind: "name_taken" }
  | { kind: "no_purpose" }
  | { kind: "purpose_long"; have: number; most: number }
  /** agent-mail could not open the name's reader lock file at all: a fault of the file, and no sign of another reader. */
  | { kind: "lock_file" }
  /** Another process holds the name's reader lock; PID and its SESSION when the lock's line names them. Never the line's host. */
  | { kind: "lock_held"; pid: number | null; session: number | null }
  /** A process of this same session has the name's turn: it reads or writes the mail just now. */
  | { kind: "busy" }
  | { kind: "turn_lock" }
  | { kind: "not_session" }
  /** OPTION when it is one this extension passes (OPTIONS), else null. */
  | { kind: "unknown_option"; option: string | null }
  | { kind: "mailbox"; what: "missing" | "unreadable" | "unwritable" | "not_mailbox" | "unsafe" }
  | { kind: "settings" }
  | { kind: "runtime_dir" }
  | { kind: "output" }
  /** A Python traceback: the exception's class when it is one of PYTHON_ERRORS, else null. Nothing of its text. */
  | { kind: "crash"; error: string | null }
  | { kind: "silent" }
  | { kind: "unrecognized" };

function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Read what a failed `agent-mail subscribe NAME CHANNEL`, `unsubscribe NAME CHANNEL` or
 * `channel create CHANNEL` wrote to standard error (see Refusal). NAME and CHANNEL are the ones
 * the command was given (NAME is the session's, for a creation too): a line about any other
 * name or channel is not recognized.
 */
export function parseRefusal(stderr: string, name: string, channel: string): Refusal {
  const raw = stderr.split(/\r?\n/);
  const lines = raw.map((line) => line.trim()).filter((line) => line !== "");
  if (lines.length === 0) return { kind: "silent" };
  // A traceback is a crash, whatever else stands on standard error. An exception's message can
  // span lines and hold anything, so no line is trusted to be "Class: message": the class is
  // named only when an unindented line starts with a class from PYTHON_ERRORS, and then that
  // listed word alone is kept.
  if (raw.some((line) => line.trimEnd() === "Traceback (most recent call last):")) {
    let error: string | null = null;
    for (const line of raw) {
      const head = /^(?:[A-Za-z_][A-Za-z0-9_]{0,40}\.){0,4}([A-Za-z]{1,40})(?::|$)/.exec(line);
      if (head && PYTHON_ERRORS.has(head[1] as string)) error = head[1] as string;
    }
    return { kind: "crash", error };
  }
  const own = lines.filter((line) => line.startsWith("agent-mail: ")).pop();
  if (own === undefined) return { kind: "unrecognized" };
  const text = own.replace(/^agent-mail: (?:error: )?/, "");
  const [n, c] = [literal(name), literal(channel)];
  const is = (pattern: string): RegExpExecArray | null => new RegExp(pattern).exec(text);
  let m: RegExpExecArray | null;
  if (is(`^there is no channel \\+${c}; `)) return { kind: "no_channel" };
  if (is(`^\\+${c} is not a channel: `)) return { kind: "not_channel" };
  if (is(`^the channel name '${c}' is reserved$`)) return { kind: "reserved_channel" };
  if (is("^invalid channel name ")) return { kind: "invalid_channel" };
  if (is(`^\\+${c} is pinned in the settings, `)) return { kind: "pinned" };
  if (is(`^\\+${c} already exists$`)) return { kind: "exists" };
  if (is(`^a session named ${c} has a member record, so \\+${c} cannot be a channel$`)) return { kind: "name_taken" };
  if (is("^a channel needs a purpose$")) return { kind: "no_purpose" };
  if ((m = is("^the purpose is ([0-9]{1,7}) characters; at most ([0-9]{1,4})$"))) return { kind: "purpose_long", have: Number(m[1]), most: Number(m[2]) };
  if ((m = is(`^${n} already has ([0-9]{1,4}) subscriptions; at most ([0-9]{1,4})$`))) return { kind: "too_many", have: Number(m[1]), most: Number(m[2]) };
  if ((m = is(`^another reader of ${n} holds its lock \\(${HOLDER_PART}\\)`))) {
    return { kind: "lock_held", pid: Number(m[1]), session: m[2] === undefined ? null : Number(m[2]) };
  }
  // "unknown (REASON)" stands where a holder would: the lock file could not be opened, so nothing says that anyone holds it.
  if (is(`^another reader of ${n} holds its lock \\(unknown \\(`)) return { kind: "lock_file" };
  if (is(`^another reader of ${n} holds its lock `)) return { kind: "lock_held", pid: null, session: null };
  if (is(`^another agent-mail process of this session is reading ${n}'s mail`)) return { kind: "busy" };
  if (is(`^cannot take ${n}'s turn lock: `)) return { kind: "turn_lock" };
  if (is("^--session [0-9]{1,10} is not the process that started this command$")) return { kind: "not_session" };
  if ((m = is("^unrecognized arguments: (--[a-z][a-z-]{0,30})(?: |$)"))) return { kind: "unknown_option", option: OPTIONS.has(m[1] as string) ? (m[1] as string) : null };
  if (is("^unrecognized arguments: ")) return { kind: "unknown_option", option: null };
  if (is("^mailbox .+ does not exist$")) return { kind: "mailbox", what: "missing" };
  if (is("^mailbox .+ cannot be read \\(")) return { kind: "mailbox", what: "unreadable" };
  if (is("^mailbox .+ cannot be written; ")) return { kind: "mailbox", what: "unwritable" };
  if (is(" is not an agent-mail (?:2 )?mailbox[ :(]")) return { kind: "mailbox", what: "not_mailbox" };
  if (is("; agent-mail uses only real directories inside the mailbox, ")) return { kind: "mailbox", what: "unsafe" };
  if (is("^(?:cannot use the runtime directory|the runtime directory) ")) return { kind: "runtime_dir" };
  if (is("^the output failed")) return { kind: "output" };
  // A settings refusal quotes the value it refuses, and a config refusal the file's own words.
  if (is("^(?:--[a-z-]+|[A-Z][A-Z0-9_]*|\\S+ in \\S.*) is .+; ") || is("^cannot read \\S") || is(": unknown key ") || is(" is not a JSON object$")) return { kind: "settings" };
  return { kind: "unrecognized" };
}

/**
 * True when TEXT, the answer to `pending NAME --format json --channel CHANNEL`, is agent-mail's
 * refusal to take CHANNEL as a channel's name: exactly that refusal, for that session and that
 * channel. Any other refusal, a bad setting of another kind among them, is not one.
 */
export function refusesChannelName(text: string, name: string, channel: string): boolean {
  try {
    const value = decode(text);
    // Only an agent-mail of 2.5 or later is asked at all: an answer that names an older one is not this program's.
    if (!versionAtLeast(value.agent_mail as string, 2, 5)) return false;
    requireKeys(value, REFUSAL_KEYS, "the refusal");
    return value.error === "bad_setting" && value.name === name && value.problem === `--channels is ['${channel}']; the channel name '${channel}' is reserved`;
  } catch (error) {
    if (error instanceof Refused) return false;
    throw error;
  }
}

/** True when VERSION (agent-mail's "2.6.0") is at least MAJOR.MINOR. */
export function versionAtLeast(version: string, major: number, minor: number): boolean {
  const match = /^(\d{1,4})\.(\d{1,4})\.\d{1,4}$/.exec(version);
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  return a > major || (a === major && b >= minor);
}
