// pi-agent-mail: a Pi extension that keeps a session with an agent-mail name
// in touch with its mailbox. With agent-mail 2.6 or later it is the session's
// reader: it runs agent-mail's doorbell, reads the mail itself when Pi is idle
// and at the start of each turn, and puts each delivery into the session, so
// the model never calls receive and an empty mailbox costs nothing. It also
// watches the agent's own agent-mail tool calls, holds back the one CLI misuse
// that loses mail, and keeps a status light of the subscribed channels and
// what waits in each. With an older agent-mail it only rings.

import { lstatSync, readlinkSync } from "node:fs";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { type Asker, type Config, Controller, type Deps, parseJoinLine, type ProcessSlot } from "./controller.ts";
import { handoverAgentMail, runAgentMail, sessionEnvironment, startDoorbell, startedBy } from "./process.ts";
import { deliveryLine, type Theme } from "./render.ts";
import { guardBash } from "./tools.ts";

/** Resolve a POSIX mailbox path as agent-mail does for its state and reader locks. */
function resolveMailboxDir(dir: string): string | null {
  // Python's os.path.realpath expands symlinks but preserves the spelling of ordinary path
  // components. Native realpath on macOS can change that spelling and thus the mailbox's key.
  try {
    const absolute = dir.startsWith("/") ? dir : `${process.cwd()}/${dir}`;
    // A replacement character can stand for a filename byte lost in UTF-8 decoding.
    if (absolute.includes("\uFFFD")) return null;
    const todo = absolute.split("/").reverse();
    const resolved: string[] = [];
    let links = 0;
    while (todo.length > 0) {
      const component = todo.pop();
      if (!component || component === ".") continue;
      if (component === "..") {
        resolved.pop();
        continue;
      }
      const path = `/${[...resolved, component].join("/")}`;
      const entry = lstatSync(path);
      if (entry.isSymbolicLink()) {
        if (++links > 40) return null;
        const target = readlinkSync(path);
        if (target.includes("\uFFFD")) return null;
        if (target.startsWith("/")) resolved.length = 0;
        todo.push(...target.split("/").reverse());
      } else {
        if (!entry.isDirectory()) return null;
        resolved.push(component);
      }
    }
    return `/${resolved.join("/")}`;
  } catch {
    return null;
  }
}

export interface AgentMailOptions {
  /** The agent-mail executable; default `agent-mail` on PATH. */
  bin?: string;
  /** Start with automatic wakes on (default) or off. */
  wake?: boolean;
  /** Seconds between refreshes of the light, 10 to 600 (default 30). */
  refreshSeconds?: number;
  /** Seconds between automatic wakes (default 20). */
  cooldownSeconds?: number;
  /** Do nothing but the bash guard. */
  disabled?: boolean;
  /** The environment agent-mail runs with; default the managed MCP server's set, taken from Pi's. */
  env?: NodeJS.ProcessEnv;
}

export const DEFAULT_REFRESH_SECONDS = 30;
export const MIN_REFRESH_SECONDS = 10;
export const MAX_REFRESH_SECONDS = 600;
export const DEFAULT_COOLDOWN_SECONDS = 20;
export const STATUS_KEY = "agent-mail";
export const MESSAGE_TYPE = "agent-mail";
/** The custom entry that keeps a name given with /mailbox in the Pi session. */
export const NAME_ENTRY = "agent-mail-name";
const NAME_VARIABLE = "AGENT_MAIL_NAME";
export const SUBCOMMANDS = ["check", "pause", "resume", "restart"] as const;

const SLOT_KEY = Symbol.for("pi-agent-mail/process-slot");
const BINDING_KEY = Symbol.for("pi-agent-mail/name-binding");

/** The name this extension put into Pi's own environment, and what stood there before. */
interface Binding {
  name: string | null;
  original: string | undefined;
}

/** One per Pi process, across reloads of this module, like the process slot. */
function binding(): Binding {
  const holder = globalThis as unknown as Record<symbol, Binding | undefined>;
  holder[BINDING_KEY] ??= { name: null, original: undefined };
  return holder[BINDING_KEY];
}

/**
 * Bind NAME as the Pi process's mailbox name, or with null take the binding away again. It
 * lives in Pi's own environment, so that the session's MCP server, which the managed launcher
 * starts with AGENT_MAIL_NAME inherited, binds the same name as the extension's runs.
 */
function bindProcessName(name: string | null): void {
  const b = binding();
  if (name !== null) {
    if (b.name === null) b.original = process.env[NAME_VARIABLE];
    b.name = name;
    process.env[NAME_VARIABLE] = name;
    return;
  }
  if (b.name === null) return;
  b.name = null;
  if (b.original === undefined) delete process.env[NAME_VARIABLE];
  else process.env[NAME_VARIABLE] = b.original;
  b.original = undefined;
}

/** ENV for one agent-mail run: with the bound name, or with UNBOUND as it was before the binding. */
function withBinding(env: NodeJS.ProcessEnv, unbound: boolean): NodeJS.ProcessEnv {
  const b = binding();
  if (b.name === null) return env;
  const out = { ...env };
  if (!unbound) out[NAME_VARIABLE] = b.name;
  else if (b.original === undefined) delete out[NAME_VARIABLE];
  else out[NAME_VARIABLE] = b.original;
  return out;
}
const PLAIN: Theme = { fg: (_color, text) => text };
// agent-mail's sources of a session's name (resolve_identity), as its environment carries them.
const NAME_SOURCES = ["AGENT_MAIL_NAME", "AGENTDECK_TITLE", "AGENTDECK_IDENTITY_FILE", "AGENTDECK_INSTANCE_ID"] as const;

function clampRefresh(seconds: number): number {
  return Math.min(MAX_REFRESH_SECONDS, Math.max(MIN_REFRESH_SECONDS, Math.round(seconds)));
}

/** Options from PI_AGENT_MAIL, PI_AGENT_MAIL_BIN, PI_AGENT_MAIL_WAKE and PI_AGENT_MAIL_REFRESH. */
export function optionsFromEnv(env: Record<string, string | undefined>): AgentMailOptions {
  const options: AgentMailOptions = {};
  if (env.PI_AGENT_MAIL?.trim().toLowerCase() === "off") options.disabled = true;
  const bin = env.PI_AGENT_MAIL_BIN?.trim();
  if (bin) options.bin = bin;
  if (env.PI_AGENT_MAIL_WAKE?.trim() === "0") options.wake = false;
  const refresh = env.PI_AGENT_MAIL_REFRESH?.trim();
  if (refresh && Number.isFinite(Number(refresh))) options.refreshSeconds = clampRefresh(Number(refresh));
  return options;
}

/** The record every instance in this Pi process shares, even across reloads of this module. */
function processSlot(): ProcessSlot {
  const holder = globalThis as unknown as Record<symbol, ProcessSlot | undefined>;
  holder[SLOT_KEY] ??= { owner: null, carry: null };
  return holder[SLOT_KEY];
}

function unref<T extends { unref?: () => unknown }>(timer: T): T {
  timer.unref?.();
  return timer;
}

/** What /mailbox adds where Pi has no dialog: that it creates no channel there, and how one is made by hand. */
export function noDialogHint(args: string): string {
  const line = parseJoinLine(args);
  const session = line?.name ?? "SESSION";
  const topics = line?.specs.map((spec) => spec.channel) ?? [];
  const commands = (topics.length > 0 ? topics : ["NAME"]).map((channel) => `\`agent-mail channel create ${channel} --purpose "TEXT"\``).join(", ");
  return (
    "agent-mail: Pi has no dialog in this mode, so /mailbox asks nothing and creates no channel here. " +
    `A channel that does not exist is made by hand, in a shell: ${commands}. ` +
    `That makes it in agent-mail's usual mailbox: if \`agent-mail doctor ${session}\` names another mailbox directory than \`agent-mail doctor\` does, the session reads that one, and \`--dir DIRECTORY\` goes before \`channel\`. ` +
    `\`agent-mail channels ${session}\` lists the channels that exist there. Then run the /mailbox line in an interactive Pi session.`
  );
}

/**
 * The dialogs of the session a command was typed in, for /mailbox to ask before it creates a
 * channel; null where Pi has none (print and JSON modes), so that nothing is created there.
 */
function asker(ctx: ExtensionContext): Asker | null {
  const ui = ctx.hasUI ? (ctx.ui as Partial<ExtensionContext["ui"]> | undefined) : undefined;
  if (typeof ui?.confirm !== "function" || typeof ui?.input !== "function") return null;
  return {
    confirm: (title, message) => ctx.ui.confirm(title, message),
    input: (title, placeholder) => ctx.ui.input(title, placeholder),
  };
}

/**
 * True while John has a draft in the TUI editor; never true outside the TUI. An editor that
 * cannot be read counts as holding a draft, so a failing context holds wakes rather than
 * letting one through.
 */
function hasDraft(ctx: ExtensionContext): boolean {
  if (ctx.mode !== "tui") return false;
  try {
    return (ctx.ui.getEditorText?.() ?? "").trim() !== "";
  } catch {
    return true;
  }
}

export function createAgentMailExtension(options: AgentMailOptions = {}): (pi: ExtensionAPI) => void {
  const bin = options.bin ?? "agent-mail";
  const config: Config = {
    wake: options.wake ?? true,
    refreshMs: clampRefresh(options.refreshSeconds ?? DEFAULT_REFRESH_SECONDS) * 1_000,
    cooldownMs: Math.max(0, options.cooldownSeconds ?? DEFAULT_COOLDOWN_SECONDS) * 1_000,
  };

  return function agentMail(pi: ExtensionAPI): void {
    let controller: Controller | null = null;
    let runs: AbortController | null = null;
    // A dialog waiting on John holds wakes. Pi delivers the start and end of a dialog in
    // separate dispatches that can arrive out of order, so the hold also lifts when John
    // types and when Pi settles, rather than counting and sticking.
    let promptOpen = false;

    // A delivery is drawn as one line, so that mail never fills the chat; with Pi's expand key
    // the renderer steps aside and Pi draws the whole message. Other messages of this type (the
    // /mailbox hand-over) are drawn by Pi as they are. It builds its own one-line component, so
    // the extension imports nothing at run time.
    (pi as unknown as { registerMessageRenderer?: (type: string, renderer: unknown) => void }).registerMessageRenderer?.(
      MESSAGE_TYPE,
      (
        message: { details?: { name?: unknown; items?: unknown; more?: unknown } },
        view: { expanded?: boolean; outputPad?: number; keyText?: (binding: string) => string },
        theme: Theme,
      ) => {
        try {
          const details = message.details;
          if (view.expanded || !details || typeof details.name !== "string" || typeof details.items !== "number") return undefined;
          let key: string | null = null;
          try {
            key = view.keyText?.("app.tools.expand") || null;
          } catch {
            key = null;
          }
          const text = deliveryLine(details.name, details.items, typeof details.more === "number" ? details.more : 0, key);
          const pad = " ".repeat(Math.max(0, view.outputPad ?? 1));
          return {
            // Two columns to spare: the envelope may be drawn wide.
            render: (width: number) => {
              const room = Math.max(0, width - pad.length - 2);
              const shown = [...text].length <= room ? text : room === 0 ? "" : `${[...text].slice(0, room - 1).join("")}…`;
              return [pad + theme.fg("dim", shown)];
            },
            invalidate() {},
          };
        } catch {
          return undefined;
        }
      },
    );

    // agent-mail's rule, in every mode: never pipe read or watch into a cutter. And where the
    // extension reads the mail, the model's own receive stops here, before the MCP server.
    pi.on("tool_call", (event) => {
      if (event.toolName !== "bash") {
        const refusal = controller?.blocks(event.toolName, event.input) ?? null;
        return refusal ? { block: true, reason: refusal } : undefined;
      }
      const command = (event.input as { command?: unknown } | undefined)?.command;
      if (typeof command !== "string") return undefined;
      const reason = guardBash(command, 0, controller?.reads() ?? false);
      return reason ? { block: true, reason } : undefined;
    });

    pi.on("session_start", (_event, ctx) => {
      controller?.stop();
      runs?.abort();
      controller = null;
      if (options.disabled) return;
      // Read at each run: a name bound with /mailbox changes Pi's environment while it runs.
      const environment = (unbound = false) => withBinding(options.env ?? sessionEnvironment(process.env), unbound);
      const aborter = new AbortController();
      runs = aborter;
      const deps: Deps = {
        slot: processSlot(),
        pid: process.pid,
        run: (args, unbound) => runAgentMail(bin, args, { env: environment(unbound), signal: aborter.signal }),
        handover: (args) => handoverAgentMail(bin, args, { env: environment(), signal: aborter.signal }),
        startDoorbell: (onLine, onExit, hold) => startDoorbell(bin, process.pid, onLine, onExit, { env: environment(), hold }),
        startedByPi: (pid) => startedBy(pid, process.pid),
        resolveDir: resolveMailboxDir,
        // Monotonic, so a clock step never stretches the cooldown; the hand-over between
        // runtimes stays inside this process, where it is comparable.
        now: () => performance.now(),
        setTimeout: (fn, ms) => unref(setTimeout(fn, ms)),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        setInterval: (fn, ms) => unref(setInterval(fn, ms)),
        clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
        // These run from timers and child-process callbacks, so none of them may throw:
        // a context that is being torn down answers "busy", "no tools" and "plain".
        isIdle: () => {
          try {
            return ctx.isIdle() && !promptOpen && !hasDraft(ctx);
          } catch {
            return false;
          }
        },
        hasNameSource: () => NAME_SOURCES.some((name) => (environment()[name] ?? "").trim() !== ""),
        bindName: bindProcessName,
        storedName: () => {
          try {
            const entry = ctx.sessionManager?.getLatestCustomEntry?.(NAME_ENTRY, { scope: "all" }) as { type?: string; data?: unknown } | undefined;
            const name = entry?.type === "custom" ? (entry.data as { name?: unknown } | undefined)?.name : undefined;
            return typeof name === "string" ? name : null;
          } catch {
            return null;
          }
        },
        storeName: (name) => pi.appendEntry(NAME_ENTRY, { name }),
        toolNames: () => {
          try {
            return pi.getActiveTools();
          } catch {
            return [];
          }
        },
        sendWake: (text, { display, details }) =>
          pi.sendMessage(
            { customType: MESSAGE_TYPE, content: text, display, details },
            { triggerTurn: true, deliverAs: "followUp" },
          ),
        setStatus: (text) => {
          try {
            if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, text);
          } catch {
            // A runtime being torn down may refuse UI calls; the light is best effort.
          }
        },
        theme: () => {
          try {
            return (ctx.ui?.theme as Theme | undefined) ?? PLAIN;
          } catch {
            return PLAIN;
          }
        },
      };
      controller = new Controller(deps, config);
      void controller.start(ctx.mode);
    });

    pi.on("session_shutdown", () => {
      controller?.stop();
      controller = null;
      runs?.abort();
      runs = null;
      promptOpen = false;
    });

    // A run is starting: when mail waits, the extension reads it and hands it to that run.
    pi.on("before_agent_start", async (event) => {
      const started = event as { messageType?: string; message?: { customType?: string } };
      const own = started.messageType === "custom" && started.message?.customType === MESSAGE_TYPE;
      const delivery = await controller?.onTurnStart(own);
      if (!delivery) return undefined;
      return { message: { customType: MESSAGE_TYPE, content: delivery.text, display: true, details: delivery.details } };
    });

    // The run holds its starting messages now: agent-mail may commit the delivery among them.
    pi.on("agent_start", () => {
      controller?.onRunStart();
    });

    pi.on("agent_settled", (event) => {
      promptOpen = false;
      void controller?.onSettled(Boolean((event as { aborted?: boolean } | undefined)?.aborted));
    });

    pi.on("ui_prompt_start", () => {
      promptOpen = true;
    });

    pi.on("ui_prompt_end", () => {
      promptOpen = false;
    });

    pi.on("input", () => {
      promptOpen = false;
      return undefined;
    });

    pi.on("tool_execution_start", (event) => {
      controller?.onToolStart(event.toolCallId, event.toolName, event.args);
    });

    pi.on("tool_execution_end", (event) => {
      controller?.onToolEnd(event.toolCallId, event.toolName);
    });

    pi.registerCommand("mailbox", {
      description: "agent-mail: join this session's mailbox and wire its topics, asking before it creates a missing one: /mailbox [NAME] [+topic | ++topic | !+topic | !++topic ...]",
      handler: async (args, ctx) => {
        let text: string;
        if (options.disabled) text = "agent-mail: off (PI_AGENT_MAIL=off)";
        // Without UI the by-hand instruction is this handler's own, below.
        else if (controller) text = await controller.mailbox(args, asker(ctx), ctx.hasUI === true);
        else text = "agent-mail: not started";
        if (ctx.hasUI) {
          ctx.ui.notify(text, "info");
          return;
        }
        // Print and JSON modes have neither a notice nor a dialog. What /mailbox did not do is
        // said on standard error, which is no part of either mode's output, with the command
        // that makes a channel by hand: nothing is created here.
        try {
          process.stderr.write(`${text}\n${noDialogHint(args)}\n`);
        } catch {
          // A closed standard error changes nothing: there is no one to tell.
        }
      },
    });

    pi.registerCommand("mailbox-check", {
      description: "agent-mail: wake this session for channel posts at most once every TIME (5m, 4h, 1d), or default; direct mail always wakes at once",
      handler: async (args, ctx) => {
        let text: string;
        if (options.disabled) text = "agent-mail: off (PI_AGENT_MAIL=off)";
        else if (controller) text = await controller.mailboxCheck(args);
        else text = "agent-mail: not started";
        if (ctx.hasUI) ctx.ui.notify(text, "info");
      },
    });

    pi.registerCommand("mail", {
      description: "agent-mail: this session's channels and waiting mail; /mail check | pause | resume | restart",
      getArgumentCompletions: (prefix: string) => {
        const items = SUBCOMMANDS.filter((word) => word.startsWith(prefix.trim())).map((word) => ({ value: word, label: word }));
        return items.length > 0 ? items : null;
      },
      handler: async (args, ctx) => {
        let text: string;
        if (options.disabled) text = "agent-mail: off (PI_AGENT_MAIL=off)";
        else if (controller) text = await controller.command(args);
        else text = "agent-mail: not started";
        if (ctx.hasUI) ctx.ui.notify(text, "info");
      },
    });
  };
}

export default createAgentMailExtension(optionsFromEnv(process.env));
