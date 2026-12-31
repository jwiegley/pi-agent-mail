// The contract against a real agent-mail 2.3 program: a private mailbox made
// with init, two subscriptions, mail of each kind, and the JSON status read by
// the extension's own parser. Skipped unless PI_AGENT_MAIL_TEST_BIN names the
// program; it never touches ~/Mailbox.

import { afterAll, describe, expect, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative as relativePath } from "node:path";

import { parseRefusal, parseRingLine, parseStatus, parseTaken, versionAtLeast } from "../src/contract.ts";
import { createAgentMailExtension } from "../src/index.ts";
import { handoverAgentMail, runAgentMail, startDoorbell } from "../src/process.ts";

const PROGRAM = process.env.PI_AGENT_MAIL_TEST_BIN;
const root = mkdtempSync(join(tmpdir(), "pi-agent-mail-contract-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(root, "home"),
    TMPDIR: join(root, "tmp"),
    AGENT_MAIL_DIR: join(root, "mailbox"),
    ...extra,
  };
}

function am(args: string[], body?: string): string {
  return execFileSync(PROGRAM as string, args, { env: env(), input: body, encoding: "utf8" });
}

describe.skipIf(!PROGRAM)("agent-mail pending --format json, for real", () => {
  test("reads a mailbox with direct mail, a wake channel, a quiet channel and a broadcast", async () => {
    for (const dir of ["home", "tmp", "mailbox"]) mkdirSync(join(root, dir), { recursive: true });
    am(["init"]);
    am(["channel", "create", "ops", "--purpose", "contract wake channel"]);
    am(["channel", "create", "notes", "--purpose", "contract quiet channel"]);
    am(["subscribe", "pi", "ops", "--wake"]);
    am(["subscribe", "pi", "notes", "--write"]);
    am(["send", "--from", "peer", "--to", "pi", "--subject", "subject-alpha", "-"], "body-one\n");
    am(["send", "--from", "peer", "--to", "+ops", "--subject", "subject-beta", "-"], "body-two\n");
    am(["send", "--from", "peer", "--to", "+notes", "--subject", "subject-gamma", "-"], "body-three\n");
    await new Promise((resolve) => setTimeout(resolve, 2_500)); // past agent-mail's 2 s settle window

    const named = await runAgentMail(PROGRAM as string, ["pending", "pi", "--format", "json"], { env: env() });
    expect(named.code).toBe(0);
    const parsed = parseStatus(named.stdout);
    expect(parsed.kind).toBe("ok");
    if (parsed.kind !== "ok") return;
    const s = parsed.status;
    expect(s.name).toBe("pi");
    expect(s.direct).toBe(1);
    expect(s.channels.map((c) => [c.name, c.unread, c.wake, c.write])).toEqual([
      ["notes", 1, false, true],
      ["ops", 1, true, false],
    ]);
    expect(s.writeTargets).toEqual(["notes"]);
    expect(s.ring?.direct).toBe(1);
    expect(s.ring?.channel).toBe(1);
    for (const peerText of ["peer", "subject-", "body-", "_from-"]) {
      expect(named.stdout.includes(peerText)).toBe(false);
    }

    const context = await runAgentMail(PROGRAM as string, ["pending", "pi", "--format", "context"], { env: env() });
    const ring = parseRingLine(context.stdout.replace(/\n$/, ""));
    expect(ring?.digest).toBe(s.ring?.digest);

    const unnamed = await runAgentMail(PROGRAM as string, ["pending", "--format", "json"], { env: env({ AGENT_MAIL_NAME: "pi" }) });
    const viaEnv = parseStatus(unnamed.stdout);
    expect(viaEnv.kind === "ok" && viaEnv.status.name).toBe("pi");
  }, 30_000); // agent-mail's settle window and about ten runs of the real program

  test("a session with no name gets one JSON failure line and nothing on stderr", () => {
    const result = spawnSync(PROGRAM as string, ["pending", "--format", "json"], { env: env(), encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toBe("");
    const parsed = parseStatus(result.stdout);
    expect(parsed.kind === "error" && parsed.error).toBe("no_identity");
  });

  test("a missing mailbox is a JSON failure too", () => {
    const missing = join(root, "no-such-mailbox");
    const result = spawnSync(PROGRAM as string, ["pending", "pi", "--format", "json"], {
      env: { ...env(), AGENT_MAIL_DIR: missing },
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    const parsed = parseStatus(result.stdout);
    expect(parsed.kind === "error" && parsed.error).toBe("mailbox_missing");
  });
});

// The extension as the reader, against a real agent-mail 2.6: this test process stands for Pi.
// Its doorbell holds the reader lock for the session, its reads and the MCP server it starts
// pass as members, and a process of any other session is refused.
const VERSION = PROGRAM ? spawnSync(PROGRAM, ["pending", "--format", "json"], { env: env(), encoding: "utf8" }).stdout : "";
const NATIVE = PROGRAM !== undefined && versionAtLeast((JSON.parse(VERSION || "{}").agent_mail as string | undefined) ?? "0.0.0", 2, 6);
const ASKS = PROGRAM !== undefined && versionAtLeast((JSON.parse(VERSION || "{}").agent_mail as string | undefined) ?? "0.0.0", 2, 5);

describe.skipIf(!NATIVE)("agent-mail 2.6 as the extension's reader, for real", () => {
  const mine = ["--session", String(process.pid)];
  const settle = () => new Promise((resolve) => setTimeout(resolve, 2_500)); // past agent-mail's 2 s settle window
  const children: ChildProcess[] = [];
  afterAll(() => {
    for (const child of children) child.kill("SIGKILL");
  });
  const waiting = () => readdirSync(join(root, "mailbox")).filter((entry) => entry.startsWith("reader_") && entry.endsWith(".txt")).length;
  const read = () => handoverAgentMail(PROGRAM as string, ["read", "reader", "--handover", ...mine], { env: env() });

  /** One request to an agent-mail MCP server over stdio, and its answer's text. */
  function server() {
    const child = spawn(PROGRAM as string, ["mcp", "--name", "reader"], { env: env(), stdio: ["pipe", "pipe", "ignore"] });
    children.push(child);
    let buffer = "";
    const answers: Array<(value: any) => void> = [];
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => {
      buffer += text;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        answers.shift()?.(JSON.parse(line));
      }
    });
    let id = 0;
    const call = (tool: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> =>
      new Promise((resolve) => {
        answers.push((value) => resolve({ text: value.result.content.map((c: any) => c.text).join(""), isError: value.result.isError }));
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: tool, arguments: args } })}\n`);
      });
    return { call, end: () => child.stdin.end() };
  }

  test("the doorbell holds the lock, the extension's reads and the MCP server take turns, and no mail is lost or read twice", async () => {
    for (const dir of ["home", "tmp", "mailbox"]) mkdirSync(join(root, dir), { recursive: true });
    if (waiting() === 0 && readdirSync(join(root, "mailbox")).length === 0) am(["init"]);

    // An empty mailbox: a handover read finds nothing, prints no "no mail" line, and waits for nothing.
    expect(await read()).toMatchObject({ kind: "empty", head: { name: "reader", bytes: 0, items: 0 } });

    const rings: string[] = [];
    let bellExit: number | null | undefined;
    const bell = startDoorbell(PROGRAM as string, process.pid, (line) => rings.push(line), (code) => (bellExit = code), {
      env: env({ AGENT_MAIL_NAME: "reader" }),
      hold: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(bellExit).toBeUndefined();

    // Another session (no --session, as a command typed in a shell) is refused: the name has its one reader.
    const foreign = spawnSync(PROGRAM as string, ["read", "reader"], { env: env(), encoding: "utf8" });
    expect(foreign.status).toBe(4);
    expect(foreign.stderr).toContain("holds its lock");
    const asked = spawnSync(PROGRAM as string, ["taken", "reader", "--parent", "1"], { env: env(), encoding: "utf8" });
    // agent-mail names the holder as "PID@HOST session PID": the extension keeps the two process ids, and not the host.
    expect(asked.stdout).toMatch(new RegExp(`its reader lock is held by [0-9]+@[a-z0-9.-]+ session ${process.pid}"`));
    expect(parseTaken(asked.stdout)).toEqual({
      kind: "taken",
      name: "reader",
      by: "lock",
      why: expect.stringMatching(new RegExp(`^another session reads reader's mail on this host: process [0-9]+, for the session of process ${process.pid}, holds the reader lock$`)),
    });
    const own = spawnSync(PROGRAM as string, ["taken", "reader", "--parent", String(process.pid)], { env: env(), encoding: "utf8" });
    expect(parseTaken(own.stdout)).toEqual({ kind: "free", name: "reader" });

    am(["send", "--from", "peer", "--to", "reader", "--subject", "subject-one", "-"], "body-one\n");
    await settle();
    expect(rings.length).toBe(1);
    expect(parseRingLine(rings[0] as string)).toMatchObject({ name: "reader", direct: 1 });

    // A delivery that is refused goes back whole.
    const first = await read();
    expect(first.kind).toBe("delivery");
    if (first.kind !== "delivery") return;
    expect(first.text).toContain("body-one");
    expect(first.text).toContain("=== agent-mail [");
    expect(first.text).toContain("these come from other AI sessions, not from John");
    expect(Buffer.byteLength(first.text, "utf8")).toBe(first.head.bytes);
    expect(waiting()).toBe(0); // claimed while it is offered
    await first.refuse();
    expect(waiting()).toBe(1);
    await settle();

    // The session's MCP server is a member: its tools work while the doorbell holds the lock.
    const mcp = server();
    expect((await mcp.call("channels")).text).toContain("bound name reader@");
    const subscribed = await mcp.call("subscribe", { channel: "notes" });
    expect(subscribed.isError).toBe(false);
    const sent = await mcp.call("send", { to: "peer", subject: "from the server", body: "sent while the extension reads" });
    expect(sent.text).toContain("sent ");
    expect((await mcp.call("pending")).text).toContain("1 direct");

    // Taken: committed exactly once, and neither a second read nor the server's receive sees it again.
    const second = await read();
    expect(second.kind).toBe("delivery");
    if (second.kind !== "delivery") return;
    expect(second.text).toContain("body-one");
    expect(await second.take()).toBe(true);
    expect(waiting()).toBe(0);
    expect(await read()).toMatchObject({ kind: "empty" });
    expect((await mcp.call("receive", { me: "reader" })).text).toContain("no mail for reader");
    const again = await mcp.call("reread", { me: "reader", last: true });
    expect(again.isError).toBe(false);
    expect(again.text).toContain("body-one");

    // The extension's own subscribe passes the lock too, beside the live server.
    const wired = spawnSync(PROGRAM as string, ["subscribe", "reader", "ops", "--wake", ...mine], { env: env(), encoding: "utf8" });
    expect(wired.status).toBe(0);

    // While the server holds a turn's worth of work, a read waits its turn rather than reading at once:
    // both run, and the mail is delivered by exactly one of them.
    am(["send", "--from", "peer", "--to", "reader", "--subject", "subject-two", "-"], "body-two\n");
    await settle();
    const [viaServer, viaExtension] = await Promise.all([mcp.call("receive", { me: "reader" }), read()]);
    const serverGot = viaServer.text.includes("body-two");
    const extensionGot = viaExtension.kind === "delivery" && viaExtension.text.includes("body-two");
    expect([serverGot, extensionGot].filter(Boolean).length).toBe(1);
    if (viaExtension.kind === "delivery") expect(await viaExtension.take()).toBe(true);
    expect(waiting()).toBe(0);

    // With the doorbell gone, the server (a member until now) takes the lock itself at its next call.
    bell.stop();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await mcp.call("reread", { me: "reader", last: true })).isError).toBe(false);
    expect(spawnSync(PROGRAM as string, ["read", "reader"], { env: env(), encoding: "utf8" }).status).toBe(4);
    mcp.end();
  }, 60_000);

  test("a subscribe to a channel that does not exist says why on standard error, which a run keeps", async () => {
    const result = await runAgentMail(PROGRAM as string, ["subscribe", "nobody", "treasury-fleet", "--no-wake", "--no-write", ...mine], { env: env() });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("agent-mail: there is no channel +treasury-fleet; agent-mail channel create makes one\n");
    expect(parseRefusal(result.stderr, "nobody", "treasury-fleet")).toEqual({ kind: "no_channel" });
  });

  test("the refusals of a real subscribe and unsubscribe are each read by their kind, and a settings value never leaves", async () => {
    const run = (args: string[], extra: Record<string, string> = {}) => runAgentMail(PROGRAM as string, args, { env: env(extra) });
    const kind = async (args: string[], extra: Record<string, string> = {}) => {
      const result = await run(args, extra);
      expect(result.code).not.toBe(0);
      return parseRefusal(result.stderr, args[1] as string, args[2] as string);
    };
    am(["channel", "create", "wired", "--purpose", "a channel for the refusals"]);
    mkdirSync(join(root, "mailbox", "+bare"));
    expect(await kind(["subscribe", "joiner", "bare", ...mine])).toEqual({ kind: "not_channel" });
    expect(await kind(["subscribe", "joiner", "all", ...mine])).toEqual({ kind: "reserved_channel" });
    expect(await kind(["subscribe", "joiner", "Wired", ...mine])).toEqual({ kind: "invalid_channel" });
    expect(await kind(["unsubscribe", "joiner", "wired", ...mine], { AGENT_MAIL_CHANNELS: "wired" })).toEqual({ kind: "pinned" });
    expect(await kind(["subscribe", "joiner", "wired", "--session", "1"])).toEqual({ kind: "not_session" });
    // An option is named only when it is one the extension passes; any other word in its place is not repeated.
    expect(await kind(["subscribe", "joiner", "wired", "--no-such-option"])).toEqual({ kind: "unknown_option", option: null });
    expect(await kind(["subscribe", "joiner", "wired", ...mine], { AGENT_MAIL_DIR: join(root, "no-such-mailbox") })).toEqual({ kind: "mailbox", what: "missing" });
    expect(await kind(["subscribe", "joiner", "wired", ...mine], { AGENT_MAIL_DIR: join(root, "home") })).toEqual({ kind: "mailbox", what: "not_mailbox" });

    // A value in the settings: agent-mail quotes it in its refusal, and the extension keeps the kind alone.
    const SECRET = "hunter2-not-for-display";
    const config = join(root, "tmp", "config.json");
    writeFileSync(config, JSON.stringify({ max_bytes: SECRET }));
    const bad = await run(["subscribe", "joiner", "wired", ...mine], { AGENT_MAIL_CONFIG: config });
    expect(bad.stderr).toContain(SECRET);
    expect(JSON.stringify(parseRefusal(bad.stderr, "joiner", "wired"))).toBe('{"kind":"settings"}');
    const viaEnv = await run(["subscribe", "joiner", "wired", ...mine], { AGENT_MAIL_MAX_BYTES: SECRET });
    expect(viaEnv.stderr).toContain(SECRET);
    expect(parseRefusal(viaEnv.stderr, "joiner", "wired")).toEqual({ kind: "settings" });
    writeFileSync(config, `{"dir": "${SECRET}`);
    const broken = await run(["subscribe", "joiner", "wired", ...mine], { AGENT_MAIL_CONFIG: config });
    expect(parseRefusal(broken.stderr, "joiner", "wired")).toEqual({ kind: "settings" });

    // The JSON answers that /mail and the status light are made from quote the value too, and it stays out of them as well.
    writeFileSync(config, JSON.stringify({ max_bytes: SECRET }));
    for (const args of [["pending", "joiner", "--format", "json"], ["taken", "joiner"]]) {
      const answer = await run(args, { AGENT_MAIL_CONFIG: config });
      expect(answer.stdout).toContain(SECRET);
      const parsed = args[0] === "pending" ? parseStatus(answer.stdout) : parseTaken(answer.stdout);
      expect(parsed).toMatchObject({ kind: "error", error: "bad_setting", problem: "agent-mail refuses one of its settings (agent-mail's own words are not shown here; `agent-mail doctor` in a shell says them)" });
      expect(JSON.stringify(parsed)).not.toContain(SECRET);
    }
    // A reserved name and a session without a name are refused in words that hold names alone, and those are shown.
    const unnamed = await run(["pending", "--format", "json"]);
    expect(parseStatus(unnamed.stdout)).toMatchObject({ kind: "error", error: "no_identity", problem: "no source names this session" });

    // A reader lock file that cannot be opened: agent-mail words it as a held lock with "unknown (REASON)"
    // for a holder, and the extension reads it as a fault of the file, with no reader to blame.
    const runtime = join(root, "runtime");
    mkdirSync(runtime, { mode: 0o700 });
    const elsewhere = { AGENT_MAIL_RUNTIME_DIR: runtime };
    expect((await run(["subscribe", "locked", "wired", ...mine], elsewhere)).code).toBe(0);
    const lockFile = readdirSync(runtime).find((entry) => entry.endsWith("-locked.reader")) as string;
    chmodSync(join(runtime, lockFile), 0o000);
    const shut = await run(["subscribe", "locked", "wired", ...mine], elsewhere);
    const asked = await run(["taken", "locked", "--parent", String(process.pid)], elsewhere);
    chmodSync(join(runtime, lockFile), 0o600);
    // taken words it as a name in use; the extension reads that no session is known to read the name.
    expect(asked.stdout).toContain('"by": "lock"');
    expect(asked.stdout).toContain("its reader lock is held by unknown (");
    expect(parseTaken(asked.stdout)).toEqual({ kind: "lock_file", name: "locked" });
    expect(shut.code).toBe(4);
    expect(shut.stderr).toContain("holds its lock (unknown (");
    expect(parseRefusal(shut.stderr, "locked", "wired")).toEqual({ kind: "lock_file" });

    // A reader of another session holds the name's lock: the lock's line names its process and host.
    let exited = false;
    const other = spawn(PROGRAM as string, ["watch", "joiner", "--forever"], { env: env(), stdio: "ignore" });
    other.on("exit", () => (exited = true));
    children.push(other);
    // Give it time to take the lock, and ask nothing meanwhile: any command that tries the lock
    // (taken does too) could hold it for the moment in which the watch starts, and refuse the watch.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const held = await run(["subscribe", "joiner", "wired", ...mine]);
    expect(exited).toBe(false);
    expect(held.code).toBe(4);
    expect(parseRefusal(held.stderr, "joiner", "wired")).toMatchObject({ kind: "lock_held", pid: other.pid, session: null });
    other.kill("SIGKILL");
  }, 60_000);

});

// /mailbox and a channel that does not exist, against a real agent-mail: wherever the extension
// asks at all, which is agent-mail 2.5 and later (the reader's own suite above needs 2.6).
describe.skipIf(!ASKS)("/mailbox creates a channel, for real", () => {
  test("/mailbox creates a missing channel only after a confirmation and a purpose, against the real program", async () => {
    // The extension itself, in a stand-in for Pi, on the private mailbox: its dialogs are answered here as John would.
    const answers: Array<boolean | string | undefined> = [];
    const dialogs: string[] = [];
    const notices: string[] = [];
    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const pi = {
      appendEntry() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        return () => {};
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        commands.set(name, options);
      },
      sendMessage() {},
      getActiveTools: () => ["read", "bash", "mcp"],
    };
    const ui: Record<string, unknown> = {
      setStatus() {},
      notify: (text: string) => notices.push(text),
      theme: { fg: (_color: string, text: string) => text },
      confirm: async (title: string) => {
        dialogs.push(title);
        if (answers.length === 0) throw new Error(`a dialog nobody expected: ${title}`);
        return answers.shift();
      },
      input: async (title: string) => {
        dialogs.push(title);
        if (answers.length === 0) throw new Error(`a dialog nobody expected: ${title}`);
        return answers.shift();
      },
    };
    const ctx = { mode: "rpc", hasUI: true, sessionManager: { getLatestCustomEntry: () => undefined }, isIdle: () => true, ui };
    createAgentMailExtension({ bin: PROGRAM as string, env: env({ AGENT_MAIL_NAME: "maker" }) })(pi as any);
    const emit = (event: string, payload: unknown) => (handlers.get(event) ?? []).map((handler) => handler(payload, ctx));
    const mailbox = async (line: string, ...said: Array<boolean | string | undefined>) => {
      answers.splice(0, answers.length, ...said);
      dialogs.length = 0;
      notices.length = 0;
      await (commands.get("mailbox") as { handler: (args: string, ctx: unknown) => Promise<void> }).handler(line, ctx);
      expect(answers).toEqual([]);
      return (notices.pop() as string).split("\n");
    };
    const channelsThere = () => readdirSync(join(root, "mailbox")).filter((entry) => entry.startsWith("+")).sort();
    const subscribed = () => {
      const status = parseStatus(am(["pending", "maker", "--format", "json"]));
      return status.kind === "ok" ? status.status.channels.map((c) => `${c.write ? "!" : ""}${c.wake ? "++" : "+"}${c.name}`) : [status.kind];
    };
    const purposeOf = (channel: string) => (am(["channels"]).split("\n").find((entry) => entry.startsWith(`+${channel}: `)) ?? "").replace(/; [0-9]+ post\(s\).*$/, "");
    const CONFIRM = (channel: string) => `Create the channel +${channel}?`;
    const PURPOSE = (channel: string) => `Purpose of +${channel}: one line, at most 200 characters. Empty, or Esc, creates nothing.`;

    if (!channelsThere().includes("+fleet")) am(["channel", "create", "fleet", "--purpose", "the default channel"]);
    am(["channel", "create", "standing", "--purpose", "a channel that exists already"]);
    am(["subscribe", "maker", "standing", "--wake"]);
    emit("session_start", { reason: "startup" });
    try {
      // The extension is up once /mail shows the session.
      for (let tries = 0; ; tries++) {
        await (commands.get("mail") as { handler: (args: string, ctx: unknown) => Promise<void> }).handler("", ctx);
        if ((notices.pop() ?? "").includes("agent-mail: maker@")) break;
        if (tries > 200) throw new Error("the extension did not start");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const start = channelsThere();
      const untouched = ["++standing"];
      expect(subscribed()).toEqual(untouched);

      // Declined, dismissed, an empty purpose, a dismissed purpose, a purpose that is too long: nothing is created, nothing is wired.
      const refusals: Array<[Array<boolean | string | undefined>, string[], string]> = [
        [[false], [CONFIRM("made")], "you declined, or dismissed the dialog"],
        [[undefined], [CONFIRM("made")], "you declined, or dismissed the dialog"],
        [[true, " \t "], [CONFIRM("made"), PURPOSE("made")], "the purpose was empty"],
        [[true, undefined], [CONFIRM("made"), PURPOSE("made")], "the dialog for its purpose was dismissed"],
        [[true, "x".repeat(201)], [CONFIRM("made"), PURPOSE("made")], "the purpose is 201 characters, and agent-mail allows 200"],
      ];
      for (const [said, asked, why] of refusals) {
        const lines = await mailbox("maker !+made", ...said);
        expect(dialogs).toEqual(asked);
        expect(lines.slice(0, 3)).toEqual([
          `agent-mail: +made does not exist and was not created: ${why}.`,
          "wired: nothing. No channel was created, and no subscription was changed.",
          "not wired: drop +standing, +fleet, !+made",
        ]);
        expect(channelsThere()).toEqual(start);
        expect(subscribed()).toEqual(untouched);
      }

      // Two missing channels on one line, the second declined: the first, though confirmed, is not created either.
      let lines = await mailbox("maker +made ++second", true, "the first", false);
      expect(dialogs).toEqual([CONFIRM("made"), PURPOSE("made"), CONFIRM("second")]);
      expect(lines.slice(0, 2)).toEqual([
        "agent-mail: +second does not exist and was not created: you declined, or dismissed the dialog.",
        "agent-mail: not created either, though you confirmed it: +made. The line was cancelled before anything was created.",
      ]);
      expect(channelsThere()).toEqual(start);
      expect(subscribed()).toEqual(untouched);

      // A creation that agent-mail refuses: a session has the name. Nothing is wired.
      am(["subscribe", "a-session", "standing"]);
      lines = await mailbox("maker +a-session", true, "a purpose");
      expect(lines.slice(0, 5)).toEqual([
        "agent-mail: channel create +a-session failed; the wiring stopped there.",
        "why: agent-mail exited 1: a session is named a-session, and a channel cannot take a session's name",
        "the mailbox does not show +a-session: it was not created.",
        "wired: nothing. No subscription was changed.",
        "not wired: drop +standing, +fleet, +a-session",
      ]);
      expect(channelsThere()).toEqual(start);
      expect(subscribed()).toEqual(untouched);

      // Two missing channels, both confirmed, each with its own purpose; an existing one on the same line is not asked about.
      const typed = "Treasury work; $(touch SHELL-RAN) `id` --wake\n 'quoted' ";
      const kept = "Treasury work; $(touch SHELL-RAN) `id` --wake 'quoted'";
      lines = await mailbox("maker !+made ++standing ++second", true, typed, true, "--help");
      expect(dialogs).toEqual([CONFIRM("made"), PURPOSE("made"), CONFIRM("second"), PURPOSE("second")]);
      expect(lines.slice(0, 3)).toEqual([
        `agent-mail: created +made, with the purpose: ${kept}`,
        "agent-mail: created +second, with the purpose: --help",
        "agent-mail: maker joined: +fleet, !+made, ++standing, ++second",
      ]);
      expect(channelsThere()).toEqual([...start, "+made", "+second"].sort());
      expect(purposeOf("made")).toBe(`+made: ${kept}`);
      expect(purposeOf("second")).toBe("+second: --help");
      expect(subscribed()).toEqual(["+fleet", "!+made", "++second", "++standing"]);
      expect(readdirSync(root).includes("SHELL-RAN") || readdirSync(process.cwd()).includes("SHELL-RAN")).toBe(false);

      // Existing channels: no dialog, and the line is wired as it always was.
      lines = await mailbox("maker +made +standing");
      expect(dialogs).toEqual([]);
      expect(lines[0]).toBe("agent-mail: maker joined: dropped +second, +fleet, +made, +standing");
      expect(channelsThere()).toEqual([...start, "+made", "+second"].sort());

      // A Pi with no dialog: nothing is created, and the notice says how to make the channel by hand.
      delete ui.confirm;
      delete ui.input;
      lines = await mailbox("maker +third");
      expect(lines.slice(0, 2)).toEqual(["agent-mail: subscribe +third failed; the wiring stopped there.", "why: agent-mail exited 1: there is no channel +third"]);
      expect(lines[4]).toContain('agent-mail channel create third --purpose "TEXT"');
      expect(channelsThere()).toEqual([...start, "+made", "+second"].sort());
    } finally {
      emit("session_shutdown", { reason: "quit" });
      (globalThis as any)[Symbol.for("pi-agent-mail/process-slot")] = undefined;
      (globalThis as any)[Symbol.for("pi-agent-mail/name-binding")] = undefined;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
  }, 120_000);

  test("the refusals of a real channel create are each read by their kind", async () => {
    const refusal = async (channel: string, purpose: string) => {
      const result = await runAgentMail(PROGRAM as string, ["channel", "create", channel, `--purpose=${purpose}`], { env: env() });
      expect(result.code).toBe(1);
      return parseRefusal(result.stderr, "maker", channel);
    };
    expect(await refusal("made", "again")).toEqual({ kind: "exists" });
    expect(await refusal("a-session", "p")).toEqual({ kind: "name_taken" });
    expect(await refusal("fresh", " \t")).toEqual({ kind: "no_purpose" });
    expect(await refusal("fresh", "y".repeat(201))).toEqual({ kind: "purpose_long", have: 201, most: 200 });
    expect(await refusal("all", "p")).toEqual({ kind: "reserved_channel" });
    // pending with --channel says whether a channel is there, and writes nothing: no subscription comes of it.
    const asked = parseStatus((await runAgentMail(PROGRAM as string, ["pending", "maker", "--format", "json", "--channel", "fresh"], { env: env() })).stdout);
    expect(asked.kind === "ok" && asked.status.channels.find((c) => c.name === "fresh")).toMatchObject({ missing: true, pinned: true });
    const after = parseStatus(am(["pending", "maker", "--format", "json"]));
    expect(after.kind === "ok" && after.status.channels.some((c) => c.name === "fresh")).toBe(false);
    expect(readdirSync(join(root, "mailbox")).includes("+fresh")).toBe(false);
    // Nor does the session's published member record name the channel that was only asked about.
    const record = join(root, "mailbox", ".agent-mail", "members", "maker.json");
    expect(existsSync(record) ? readFileSync(record, "utf8") : "").not.toContain("fresh");
  });

  /** Every file under DIR with the SHA-256 of its content, but for lock files and the log, which a run may touch. */
  const snapshot = (dir: string): string[] => {
    const out: string[] = [];
    const walk = (at: string) => {
      for (const entry of readdirSync(at, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
        const path = join(at, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile() && !/\.(reader|turn|bell)$/.test(entry.name) && entry.name !== "log") out.push(`${createHash("sha256").update(readFileSync(path)).digest("hex")} ${path}`);
      }
    };
    walk(dir);
    return out;
  };

  test("asking whether a channel exists, and where a creation would land, changes no file of the mailbox, the state or the runtime directory", async () => {
    const before = snapshot(root);
    // The snapshot sees the mailbox: the session's state and member record and the channels' markers are in it.
    expect(before.length).toBeGreaterThan(5);
    expect(before.some((line) => line.endsWith(join("members", "maker.json")))).toBe(true);
    expect(before.some((line) => line.endsWith(join("+made", ".agent-mail-channel")))).toBe(true);
    // The questions /mailbox asks, as it asks them: the mailbox directory, then each channel with that directory named.
    const dir = join(root, "mailbox");
    for (const args of [
      ["pending", "maker", "--format", "json", "--channel", "never-made"],
      ["doctor", "maker"],
      [`--dir=${dir}`, "pending", "maker", "--format", "json", "--channel", "never-made"],
      [`--dir=${dir}`, "pending", "maker", "--format", "json", "--channel", "all"],
      [`--dir=${dir}`, "pending", "maker", "--format", "json"],
    ]) {
      const asked = await runAgentMail(PROGRAM as string, args, { env: env() });
      expect(asked.spawnError).toBeNull();
      expect(asked.stdout.length).toBeGreaterThan(0);
      expect(snapshot(root)).toEqual(before);
    }
    expect(before.join("\n")).not.toContain("never-made");
    // And the snapshot does tell a change: a real creation alters it.
    am(["channel", "create", "snapshot-proof", "--purpose", "shows that the snapshot sees a change"]);
    expect(snapshot(root)).not.toEqual(before);
  });

  /** The extension in a stand-in for Pi on ENVIRONMENT, with John's ANSWERS to its dialogs; what /mailbox LINE said, and what it asked. */
  async function joinAs(
    session: string,
    environment: NodeJS.ProcessEnv,
    line: string,
    answers: Array<boolean | string | undefined | (() => boolean | string | undefined)>,
    program: string = PROGRAM as string,
  ) {
    const dialogs: string[] = [];
    const notices: string[] = [];
    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const pi = {
      appendEntry() {},
      registerMessageRenderer() {},
      on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        return () => {};
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        commands.set(name, options);
      },
      sendMessage() {},
      getActiveTools: () => ["read", "bash", "mcp"],
    };
    const answer = (title: string) => {
      dialogs.push(title);
      if (answers.length === 0) throw new Error(`a dialog nobody expected: ${title}`);
      const next = answers.shift();
      // A function stands for what happens while the dialog is open, before John answers it.
      return typeof next === "function" ? next() : next;
    };
    const ui = { setStatus() {}, notify: (text: string) => notices.push(text), theme: { fg: (_color: string, text: string) => text }, confirm: async (title: string) => answer(title), input: async (title: string) => answer(title) };
    const ctx = { mode: "rpc", hasUI: true, sessionManager: { getLatestCustomEntry: () => undefined }, isIdle: () => true, ui };
    createAgentMailExtension({ bin: program, env: environment })(pi as any);
    const emit = (event: string, payload: unknown) => (handlers.get(event) ?? []).map((handler) => handler(payload, ctx));
    emit("session_start", { reason: "startup" });
    try {
      for (let tries = 0; ; tries++) {
        await (commands.get("mail") as { handler: (args: string, ctx: unknown) => Promise<void> }).handler("", ctx);
        if ((notices.pop() ?? "").includes(`agent-mail: ${session}@`)) break;
        if (tries > 200) throw new Error("the extension did not start");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await (commands.get("mailbox") as { handler: (args: string, ctx: unknown) => Promise<void> }).handler(line, ctx);
      return { lines: (notices.pop() as string).split("\n"), dialogs, left: answers.length };
    } finally {
      emit("session_shutdown", { reason: "quit" });
      (globalThis as any)[Symbol.for("pi-agent-mail/process-slot")] = undefined;
      (globalThis as any)[Symbol.for("pi-agent-mail/name-binding")] = undefined;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
  }

  test("a session whose settings give it a mailbox of its own: the channel is created there, and not in the shared mailbox", async () => {
    // agent-mail's config gives the session "apart" its own directory. `channel create` takes no session name,
    // so on its own it makes a channel in the shared mailbox, which that session does not read.
    const shared = join(root, "shared mailbox");
    const own = join(root, "own mailbox");
    const config = join(root, "tmp", "apart.json");
    writeFileSync(config, JSON.stringify({ dir: shared, sessions: { apart: { dir: own } } }));
    const apart: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), TMPDIR: join(root, "tmp"), AGENT_MAIL_CONFIG: config, AGENT_MAIL_NAME: "apart" };
    const run = (args: string[]) => execFileSync(PROGRAM as string, args, { env: apart, encoding: "utf8" });
    const channelsIn = (dir: string) => readdirSync(dir).filter((entry) => entry.startsWith("+")).sort();
    for (const dir of [shared, own]) {
      run(["--dir", dir, "init"]);
      run(["--dir", dir, "channel", "create", "fleet", "--purpose", "the default channel"]);
    }
    // The premise, with the real program: a creation without a name or a directory lands in the shared mailbox.
    run(["channel", "create", "premise", "--purpose", "made without a session name"]);
    expect(channelsIn(shared)).toEqual(["+fleet", "+premise"]);
    expect(channelsIn(own)).toEqual(["+fleet"]);
    run(["subscribe", "apart", "fleet"]);

    const said = await joinAs("apart", apart, "apart !++wanted", [true, "made where the session reads"]);
    expect(said.dialogs).toEqual(["Create the channel +wanted?", "Purpose of +wanted: one line, at most 200 characters. Empty, or Esc, creates nothing."]);
    expect(said.lines.slice(0, 2)).toEqual(["agent-mail: created +wanted, with the purpose: made where the session reads", "agent-mail: apart joined: +fleet, !++wanted"]);
    // In the session's own mailbox, and not in the shared one.
    expect(channelsIn(own)).toEqual(["+fleet", "+wanted"]);
    expect(channelsIn(shared)).toEqual(["+fleet", "+premise"]);
    expect(run(["--dir", own, "channels", "apart"])).toContain("+wanted (you, wake, write): made where the session reads;");
    // The notice names no directory.
    expect(said.lines.join("\n")).not.toContain(root);

    // What the notices say of making a channel by hand, checked against the program: the bare command makes it in
    // agent-mail's usual mailbox; `doctor NAME` and `doctor` name different directories for this session; and with
    // --dir before `channel` the channel is made where the session reads, where `channels NAME` then lists it.
    const mailboxLine = (args: string[]) => run(args).split("\n").find((entry) => entry.startsWith("mailbox ")) as string;
    expect(mailboxLine(["doctor", "apart"])).not.toBe(mailboxLine(["doctor"]));
    expect(mailboxLine(["doctor", "apart"])).toBe(`mailbox ${own}: marked with .agent-mail-mailbox-v2`);
    run(["channel", "create", "by-hand-bare", "--purpose", "the bare command"]);
    run(["--dir", own, "channel", "create", "by-hand-dir", "--purpose", "with the directory"]);
    expect(channelsIn(shared)).toEqual(["+by-hand-bare", "+fleet", "+premise"]);
    expect(channelsIn(own)).toEqual(["+by-hand-dir", "+fleet", "+wanted"]);
    const listed = run(["channels", "apart"]);
    expect(listed).toContain("+by-hand-dir: ");
    expect(listed).not.toContain("+by-hand-bare");
  }, 60_000);

  test("settings that change once the wiring has begun: every step still goes to the mailbox the channel was made in, and the other is not touched", async () => {
    // The config is rewritten at the first subscribe or unsubscribe of the line, after every check the extension
    // makes before it wires. The channel was confirmed and made for mailbox A, so the steps go to A; the session's
    // subscriptions in mailbox B, which it reads from then on, are neither dropped nor added to.
    const a = join(root, "mailbox-a");
    const b = join(root, "mailbox-b");
    const config = join(root, "tmp", "switching.json");
    const mark = join(root, "tmp", "switched");
    writeFileSync(config, JSON.stringify({ dir: a }));
    const switching: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), TMPDIR: join(root, "tmp"), AGENT_MAIL_CONFIG: config, AGENT_MAIL_NAME: "switcher" };
    const run = (args: string[]) => execFileSync(PROGRAM as string, args, { env: switching, encoding: "utf8" });
    const channelsIn = (dir: string) => readdirSync(dir).filter((entry) => entry.startsWith("+")).sort();
    const subscribedIn = (dir: string) => {
      const status = parseStatus(run(["--dir", dir, "pending", "switcher", "--format", "json"]));
      return status.kind === "ok" ? status.status.channels.map((c) => `${c.wake ? "++" : "+"}${c.name}`) : [status.kind];
    };
    for (const dir of [a, b]) {
      run(["--dir", dir, "init"]);
      run(["--dir", dir, "channel", "create", "fleet", "--purpose", "the default channel"]);
      run(["--dir", dir, "channel", "create", "kept", "--purpose", "a subscription to keep or to drop"]);
      run(["--dir", dir, "subscribe", "switcher", "kept", "--wake"]);
    }
    // A stand-in for the program that rewrites the config at the first subscribe or unsubscribe, then runs the program itself.
    const wrapper = join(root, "tmp", "switching-agent-mail");
    writeFileSync(
      wrapper,
      `#!/bin/sh\ncase " $* " in\n*" subscribe "* | *" unsubscribe "*)\n  if [ ! -e '${mark}' ]; then : >'${mark}'; printf '%s' '${JSON.stringify({ dir: b })}' >'${config}'; fi\n  ;;\nesac\nexec '${PROGRAM}' "$@"\n`,
    );
    chmodSync(wrapper, 0o755);

    const said = await joinAs("switcher", switching, "switcher ++wanted", [true, "made for mailbox a"], wrapper);
    expect(existsSync(mark)).toBe(true);
    expect(said.lines.slice(0, 2)).toEqual(["agent-mail: created +wanted, with the purpose: made for mailbox a", "agent-mail: switcher joined: dropped +kept, +fleet, ++wanted"]);
    expect(said.lines[2]).toContain("agent-mail: note: agent-mail's settings changed while the line was wired.");
    // Mailbox A: the channel, and the line's subscriptions. Mailbox B: no channel, and its subscription as it was.
    expect(channelsIn(a)).toEqual(["+fleet", "+kept", "+wanted"]);
    expect(channelsIn(b)).toEqual(["+fleet", "+kept"]);
    expect(subscribedIn(a)).toEqual(["+fleet", "++wanted"]);
    expect(subscribedIn(b)).toEqual(["++kept"]);
    expect(said.lines.join("\n")).not.toContain(root);
  }, 60_000);

  test("a mailbox directory that the settings give as a relative path: existing channels are wired as before, and a missing one is created there", async () => {
    // agent-mail accepts a relative directory, and its doctor names it as given. Every run of the extension has this
    // process's working directory, so the path is given relative to it.
    const mailbox = join(root, "relative-mailbox");
    const relative = relativePath(process.cwd(), mailbox);
    expect(relative.startsWith("/")).toBe(false);
    const config = join(root, "tmp", "relative.json");
    writeFileSync(config, JSON.stringify({ dir: relative }));
    const rel: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), TMPDIR: join(root, "tmp"), AGENT_MAIL_CONFIG: config, AGENT_MAIL_NAME: "relative" };
    const run = (args: string[]) => execFileSync(PROGRAM as string, args, { env: rel, encoding: "utf8" });
    run(["init"]);
    run(["channel", "create", "fleet", "--purpose", "the default channel"]);
    run(["channel", "create", "standing", "--purpose", "a channel that exists"]);
    expect(run(["doctor", "relative"]).split("\n")[1]).toBe(`mailbox ${relative}: marked with .agent-mail-mailbox-v2`);
    // Existing channels: no dialog, wired as before.
    const wired = await joinAs("relative", rel, "relative ++standing", []);
    expect(wired.dialogs).toEqual([]);
    expect(wired.lines[0]).toBe("agent-mail: relative joined: +fleet, ++standing");
    // A missing one: created in that mailbox, and wired.
    const made = await joinAs("relative", rel, "relative ++standing !+made-here", [true, "made in the relative mailbox"]);
    expect(made.lines.slice(0, 2)).toEqual(["agent-mail: created +made-here, with the purpose: made in the relative mailbox", "agent-mail: relative joined: +fleet, ++standing, !+made-here"]);
    expect(readdirSync(mailbox).filter((entry) => entry.startsWith("+")).sort()).toEqual(["+fleet", "+made-here", "+standing"]);
  }, 60_000);

  test("a relative path follows a symlink before resolving its parent, preserving the mailbox's state key", async () => {
    const actual = join(root, "symlink-target");
    const otherSpelling = join(root, "SYMLINK-TARGET");
    const lexical = join(root, "symlink-origin");
    for (const directory of [join(actual, "child"), lexical, join(root, "home"), join(root, "tmp")]) mkdirSync(directory, { recursive: true });
    // On a case-insensitive filesystem the same directory has a different state key at this spelling.
    // Exercise that distinction where supported; still test link/.. on a case-sensitive filesystem.
    const target = existsSync(otherSpelling) ? otherSpelling : actual;
    symlinkSync(join(target, "child"), join(lexical, "link"), "dir");
    // `join` would collapse `..` before the filesystem could follow the link.
    const relative = `${relativePath(process.cwd(), lexical)}/link/..`;
    const config = join(root, "tmp", "symlink.json");
    writeFileSync(config, JSON.stringify({ dir: relative }));
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), TMPDIR: join(root, "tmp"), AGENT_MAIL_CONFIG: config, AGENT_MAIL_NAME: "symlink" };
    const run = (mailbox: string, ...args: string[]) => execFileSync(PROGRAM as string, [`--dir=${mailbox}`, ...args], { env, encoding: "utf8" });
    for (const mailbox of [target, lexical]) {
      run(mailbox, "init");
      run(mailbox, "channel", "create", "fleet", "--purpose", "the default channel");
      run(mailbox, "channel", "create", "old", "--purpose", "a channel to drop");
      run(mailbox, "subscribe", "symlink", "old");
    }
    const unrelated = snapshot(lexical);
    expect(unrelated.length).toBeGreaterThan(0);
    const made = await joinAs("symlink", env, "symlink !++made-here", [true, "made at the symlink target"]);
    expect(made.lines.slice(0, 2)).toEqual([
      "agent-mail: created +made-here, with the purpose: made at the symlink target",
      "agent-mail: symlink joined: dropped +old, +fleet, !++made-here",
    ]);
    expect(existsSync(join(actual, "+made-here"))).toBe(true);
    expect(snapshot(lexical)).toEqual(unrelated);
    // Use the settings path, not the spelling that Pi chose: this is the state the session reads.
    const answer = parseStatus(execFileSync(PROGRAM as string, ["pending", "symlink", "--format", "json"], { env, encoding: "utf8" }));
    expect(answer.kind === "ok" && answer.status.channels.map(({ name }) => name).sort()).toEqual(["fleet", "made-here"]);
    if (target !== actual) {
      const other = parseStatus(run(actual, "pending", "symlink", "--format", "json"));
      expect(other.kind === "ok" && other.status.channels).toEqual([]);
    }
  }, 60_000);

  test("settings that change while a dialog is open: nothing is created, in the old mailbox or in the new one", async () => {
    // While John reads the purpose dialog, agent-mail's config is changed so that the session reads another mailbox.
    // What he confirmed was asked of the first one, so no channel is made in either.
    const first = join(root, "first-mailbox");
    const second = join(root, "second-mailbox");
    const config = join(root, "tmp", "moving.json");
    writeFileSync(config, JSON.stringify({ dir: first }));
    const moving: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), TMPDIR: join(root, "tmp"), AGENT_MAIL_CONFIG: config, AGENT_MAIL_NAME: "mover" };
    const run = (args: string[]) => execFileSync(PROGRAM as string, args, { env: moving, encoding: "utf8" });
    const channelsIn = (dir: string) => readdirSync(dir).filter((entry) => entry.startsWith("+")).sort();
    for (const dir of [first, second]) {
      run(["--dir", dir, "init"]);
      run(["--dir", dir, "channel", "create", "fleet", "--purpose", "the default channel"]);
    }
    run(["subscribe", "mover", "fleet"]);
    const said = await joinAs("mover", moving, "mover ++wanted", [
      true,
      () => {
        writeFileSync(config, JSON.stringify({ dir: second }));
        return "typed after the settings changed";
      },
    ]);
    expect(said.dialogs.length).toBe(2);
    expect(said.lines.slice(0, 2)).toEqual([
      "agent-mail: +wanted was not created, though you confirmed it: the mailbox directory this session reads is not the one it read when the line was typed (agent-mail's settings changed meanwhile), or it can no longer be established, or agent-mail is no longer one of 2.5 or later.",
      "wired: nothing. No channel was created, and no subscription was changed.",
    ]);
    expect(channelsIn(first)).toEqual(["+fleet"]);
    expect(channelsIn(second)).toEqual(["+fleet"]);
    expect(said.lines.join("\n")).not.toContain(root);
    // The settings change to a directory that does not exist, whose name holds a line that reads as the first mailbox's:
    // the real doctor quotes it in a finding, and that line names no directory this session reads.
    writeFileSync(config, JSON.stringify({ dir: first }));
    // A second such name starts with doctor's exact finding that the first mailbox cannot be written, so that the report reads, line for line, as a true one of the first mailbox.
    const unwritable = "cannot be written; agent-mail writes each send, claim and archived copy there, so check that you own it and that its mode lets you write in it (0700)";
    for (const crafted of [`${join(root, "gone")}\nmailbox ${first}: marked with .agent-mail-mailbox-v2\nrest`, `${first} ${unwritable}\nmailbox ${first}: marked with .agent-mail-mailbox-v2\nrest`]) {
      writeFileSync(config, JSON.stringify({ dir: first }));
      const forged = await joinAs("mover", moving, "mover ++wanted", [
        true,
        () => {
          writeFileSync(config, JSON.stringify({ dir: crafted }));
          return "typed after the settings changed";
        },
      ]);
      const report = spawnSync(PROGRAM as string, ["doctor", "mover"], { env: moving, encoding: "utf8" }).stdout.split("\n");
      expect(report).toContain(`mailbox ${first}: marked with .agent-mail-mailbox-v2`);
      expect(forged.dialogs.length).toBe(2);
      expect(forged.lines[0]).toContain("agent-mail: +wanted was not created, though you confirmed it: the mailbox directory this session reads is not the one it read when the line was typed");
      expect(channelsIn(first)).toEqual(["+fleet"]);
      expect(channelsIn(second)).toEqual(["+fleet"]);
    }
    writeFileSync(config, JSON.stringify({ dir: second }));
    // Run again, as the notice says: John is asked again, and the channel is made where the session reads now.
    const again = await joinAs("mover", moving, "mover ++wanted", [true, "typed again"]);
    expect(again.lines[0]).toBe("agent-mail: created +wanted, with the purpose: typed again");
    expect(channelsIn(first)).toEqual(["+fleet"]);
    expect(channelsIn(second)).toEqual(["+fleet", "+wanted"]);
  }, 60_000);

  test("a reserved name on a /mailbox line: its creation is refused by the real program, and nothing is wired", async () => {
    const reader: NodeJS.ProcessEnv = { ...env(), AGENT_MAIL_NAME: "maker" };
    const subscribedNow = () => {
      const status = parseStatus(am(["pending", "maker", "--format", "json"]));
      return status.kind === "ok" ? status.status.channels.map((c) => c.name) : [status.kind];
    };
    const before = subscribedNow();
    const channels = readdirSync(join(root, "mailbox")).filter((entry) => entry.startsWith("+")).sort();
    const said = await joinAs("maker", reader, "maker +all", [true, "a purpose"]);
    expect(said.dialogs).toEqual(["Create the channel +all?", "Purpose of +all: one line, at most 200 characters. Empty, or Esc, creates nothing."]);
    expect(said.lines.slice(0, 2)).toEqual(["agent-mail: channel create +all failed; the wiring stopped there.", "why: agent-mail exited 1: the channel name all is reserved"]);
    expect(said.lines[2]).toBe("agent-mail does not take all as a channel's name, so there is no such channel.");
    expect(said.lines[3]).toBe("wired: nothing. No subscription was changed.");
    expect(said.lines[5]).toBe("next: choose another channel name (lower-case letters, digits, dots and single hyphens), and run /mailbox with it.");
    expect(subscribedNow()).toEqual(before);
    expect(readdirSync(join(root, "mailbox")).filter((entry) => entry.startsWith("+")).sort()).toEqual(channels);
  }, 60_000);


  test("an unclear answer of the real program to whether a channel exists: John is not asked, nothing is created, nothing is dropped", async () => {
    const reader: NodeJS.ProcessEnv = { ...env(), AGENT_MAIL_NAME: "maker" };
    const run = (args: string[]) => execFileSync(PROGRAM as string, args, { env: env(), encoding: "utf8" });
    if (!readdirSync(join(root, "mailbox")).includes("+exists-already")) run(["channel", "create", "exists-already", "--purpose", "a channel that exists, and that maker does not subscribe to"]);
    const state = () => {
      const status = parseStatus(run(["pending", "maker", "--format", "json"]));
      const subscribed = status.kind === "ok" ? status.status.channels.map((c) => `${c.write ? "!" : ""}${c.wake ? "++" : "+"}${c.name}`) : [status.kind];
      return { subscribed, channels: readdirSync(join(root, "mailbox")).filter((entry) => entry.startsWith("+")).sort() };
    };
    // maker gets a subscription that the lines below do not name: an unclear answer must not let a line drop it.
    if (!readdirSync(join(root, "mailbox")).includes("+must-stay")) run(["channel", "create", "must-stay", "--purpose", "a subscription that an unclear answer must not drop"]);
    run(["subscribe", "maker", "must-stay", "--wake"]);
    const before = state();
    expect(before.subscribed).toContain("++must-stay");
    /** The real program, except for a run that asks about a channel: there FAULT runs, with "$@" that run's arguments. */
    const faulty = (label: string, fault: string) => {
      const path = join(root, "tmp", `faulty-${label}`);
      writeFileSync(path, `#!/bin/sh\ncase " $* " in\n*" --channel "*)\n  ${fault}\n  ;;\nesac\nexec '${PROGRAM}' "$@"\n`);
      chmodSync(path, 0o755);
      return path;
    };
    const real = `'${PROGRAM}' "$@"`;
    // The real program with one function of its own made to raise, so that it answers with its own internal_error.
    const python = readFileSync(PROGRAM as string, "utf8").split("\n")[0]?.replace(/^#!/, "").replace(/ -I$/, "") as string;
    const raising = join(root, "tmp", "raising.py");
    writeFileSync(
      raising,
      [
        "import sys, importlib.machinery, importlib.util",
        'loader = importlib.machinery.SourceFileLoader("agent_mail_real", sys.argv[1])',
        'spec = importlib.util.spec_from_loader("agent_mail_real", loader)',
        "mod = importlib.util.module_from_spec(spec)",
        'sys.modules["agent_mail_real"] = mod',
        "loader.exec_module(mod)",
        "def boom(*a, **k):",
        '    raise KeyError("planted-secret-text")',
        "mod.pending_status = boom",
        "sys.exit(mod.main(sys.argv[2:]))",
        "",
      ].join("\n"),
    );
    // Each fault with the topic asked about, and what the real program then answers: [status, signal, a word of its standard output].
    const cases: Array<[string, string, string, [number | null, string | null, string] | null]> = [
      ["setting", `AGENT_MAIL_MAX_BYTES=not-a-number exec ${real}`, "exists-already", [1, null, '"error": "bad_setting"']],
      ["missing", `AGENT_MAIL_DIR='${join(root, "no-such-mailbox")}' exec ${real}`, "exists-already", [1, null, '"error": "mailbox_missing"']],
      ["usage", `exec ${real} --no-such-option`, "exists-already", [2, null, ""]],
      // agent-mail's own internal error, and a plain answer beside a traceback on standard error.
      ["internal", `exec '${python}' -I '${raising}' '${PROGRAM}' "$@"`, "exists-already", [1, null, '"error": "internal_error"']],
      ["stderr", `echo 'Traceback (most recent call last):' >&2; echo 'KeyError: planted-secret-text' >&2; exec ${real}`, "never-made-either", [0, null, '"missing": true']],
      // agent-mail's own refusal of a reserved name, from a run that was killed, or that ended with another status than a refusal's.
      ["killed", `${real}; kill -9 $$`, "all", [null, "SIGKILL", "the channel name 'all' is reserved"]],
      ["status2", `${real}; exit 2`, "all", [2, null, "the channel name 'all' is reserved"]],
      ["status0", `${real}; exit 0`, "all", [0, null, "the channel name 'all' is reserved"]],
      // No answer within the 10 s a run gets.
      ["slow", "sleep 30", "exists-already", null],
    ];
    for (const [label, fault, topic, premise] of cases) {
      const program = faulty(label, fault);
      if (premise !== null) {
        const answer = await runAgentMail(program, ["pending", "maker", "--format", "json", "--channel", topic], { env: env() });
        expect([label, answer.code, answer.signal]).toEqual([label, premise[0], premise[1]]);
        expect(answer.stdout).toContain(premise[2]);
      }
      const said = await joinAs("maker", reader, `maker +${topic}`, [], program);
      expect([label, said.dialogs]).toEqual([label, []]);
      expect([label, ...said.lines.slice(0, 2)]).toEqual([
        label,
        `agent-mail: whether +${topic} exists could not be established: agent-mail gave no usable answer when it was asked. You were asked nothing.`,
        "wired: nothing. No channel was created, and no subscription was changed.",
      ]);
      expect([label, state()]).toEqual([label, before]);
      expect(said.lines.join("\n")).not.toContain("planted-secret-text");
    }
    // The same two lines with the real program itself: the channel that exists is wired with no question, and nothing was wrong with it.
    const plain = await joinAs("maker", reader, `maker ${before.subscribed.filter((entry) => entry !== "+fleet").join(" ")} +exists-already`, []);
    expect(plain.dialogs).toEqual([]);
    expect(plain.lines[0]).toContain("agent-mail: maker joined: ");
    expect(state().subscribed).toContain("+exists-already");
  }, 180_000);

  test("a creation that the real program refuses because the mailbox cannot be written: reported as a failed step, and nothing is wired", async () => {
    const mailbox = join(root, "read-only-mailbox");
    const locked: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), TMPDIR: join(root, "tmp"), AGENT_MAIL_DIR: mailbox, AGENT_MAIL_NAME: "locked-out" };
    const run = (args: string[]) => execFileSync(PROGRAM as string, args, { env: locked, encoding: "utf8" });
    run(["init"]);
    run(["channel", "create", "fleet", "--purpose", "the default channel"]);
    run(["channel", "create", "kept", "--purpose", "a subscription that must stay"]);
    run(["subscribe", "locked-out", "kept", "--wake"]);
    const subscribed = () => {
      const status = parseStatus(run(["pending", "locked-out", "--format", "json"]));
      return status.kind === "ok" ? status.status.channels.map((c) => c.name) : [status.kind];
    };
    chmodSync(mailbox, 0o555);
    try {
      // The premise: the real program refuses the creation, in words that name the directory.
      const refused = await runAgentMail(PROGRAM as string, ["channel", "create", "wanted", "--purpose=p"], { env: locked });
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(`mailbox ${mailbox} cannot be written`);
      const said = await joinAs("locked-out", locked, "locked-out ++wanted", [true, "a purpose"]);
      expect(said.dialogs.length).toBe(2);
      expect(said.lines.slice(0, 5)).toEqual([
        "agent-mail: channel create +wanted failed; the wiring stopped there.",
        "why: agent-mail exited 1: the mailbox directory cannot be written",
        "the mailbox does not show +wanted: it was not created.",
        "wired: nothing. No subscription was changed.",
        "not wired: drop +kept, +fleet, ++wanted",
      ]);
      expect(said.lines.join("\n")).not.toContain(root);
      expect(subscribed()).toEqual(["kept"]);
    } finally {
      chmodSync(mailbox, 0o700);
    }
    expect(readdirSync(mailbox).filter((entry) => entry.startsWith("+")).sort()).toEqual(["+fleet", "+kept"]);
  }, 60_000);

  test("a mailbox directory with a line break in its name, which the real doctor reports on two lines: nothing is created, in it or in the directory its first line names", async () => {
    // The first line of the report, read alone, names the shorter directory, which is a mailbox too.
    const short = join(root, "short");
    const long = `${short}: marked with .agent-mail-mailbox-v2\nsuffix`;
    const config = join(root, "tmp", "newline.json");
    writeFileSync(config, JSON.stringify({ dir: long }));
    const odd: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), TMPDIR: join(root, "tmp"), AGENT_MAIL_CONFIG: config, AGENT_MAIL_NAME: "odd" };
    const run = (args: string[]) => execFileSync(PROGRAM as string, args, { env: odd, encoding: "utf8" });
    for (const dir of [short, long]) {
      run(["--dir", dir, "init"]);
      run(["--dir", dir, "channel", "create", "fleet", "--purpose", "the default channel"]);
    }
    run(["subscribe", "odd", "fleet"]);
    // The premise: the report's mailbox line is the shorter directory's, word for word.
    expect(run(["doctor", "odd"]).split("\n").slice(1, 3)).toEqual([`mailbox ${short}: marked with .agent-mail-mailbox-v2`, "suffix: marked with .agent-mail-mailbox-v2"]);
    const said = await joinAs("odd", odd, "odd ++wanted", []);
    expect(said.dialogs).toEqual([]);
    expect(said.lines.slice(0, 2)).toEqual([
      "agent-mail: +wanted does not exist, and /mailbox did not offer to create it: the mailbox directory this session reads could not be established, and a creation must name it to agent-mail. You were asked nothing.",
      "wired: nothing. No channel was created, and no subscription was changed.",
    ]);
    for (const dir of [short, long]) expect(readdirSync(dir).filter((entry) => entry.startsWith("+"))).toEqual(["+fleet"]);
  }, 60_000);
});

describe.skipIf(!NATIVE)("agent-mail 2.6: taken, for real", () => {
  test("taken refuses a reserved name, as JSON", () => {
    const result = spawnSync(PROGRAM as string, ["taken", "agent-mail"], { env: env(), encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    expect(parseTaken(result.stdout)).toEqual({ kind: "error", error: "reserved_name", problem: "the mailbox name 'agent-mail' is reserved" });
  });
});
