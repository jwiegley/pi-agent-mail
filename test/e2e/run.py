#!/usr/bin/env python3
"""End-to-end check of pi-agent-mail in real Pi.

Runs Pi in RPC mode with this extension, a faux provider (no network and no
model), and a private mailbox. With agent-mail 2.6 or later, where the
extension is the reader, it checks: the status light; turns on an empty
mailbox that call no tool and show no mail line; a quiet post that wakes
nobody and is delivered with the next turn; direct mail that the extension
reads and delivers itself, with no receive call; a receive the model tries
anyway, blocked; the other mail tools through the real pi-mcp-adapter beside
the extension's lock; the bash guard; /mail; a session replacement; /mailbox
NAME in a session whose title is reserved; a /mailbox line that names a
channel that does not exist, which is created only once the dialogs were
answered with a confirmation and a purpose, and is then wired; print and
JSON modes, where /mailbox creates nothing and says so on standard error; and
that no doorbell outlives Pi.
With an older agent-mail it checks the wake notice and the model's receive.

Environment:
  PI_AGENT_MAIL_TEST_BIN    agent-mail 2.3 or later, for the full run (required)
  PI_AGENT_MAIL_LEGACY_BIN  agent-mail 2.2.x, for a legacy-mode run (optional)
  PI_MCP_ADAPTER            pi-mcp-adapter's index.ts; without it the steps
                            that call a mail tool are left out
  PI_BIN                    Pi (default: pi on PATH)
  PI_AGENT_MAIL_EXTENSION   the extension entry to load (default: src/index.ts),
                            for example the entry nix-config generates
  PI_AGENT_MAIL_USE_ENTRY_BIN=1
                            leave PI_AGENT_MAIL_BIN unset in the full and
                            replacement runs, so the entry's own agent-mail
                            runs; PI_AGENT_MAIL_TEST_BIN should name that same
                            program

Every run gets a private HOME, TMPDIR, Pi agent directory and mailbox, made
with agent-mail init; it never touches ~/Mailbox.
"""

import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import time

ROOT = Path(__file__).resolve().parents[2]
EXTENSION = Path(os.environ.get("PI_AGENT_MAIL_EXTENSION") or ROOT / "src" / "index.ts")
FAUX = ROOT / "test" / "e2e" / "faux-provider.ts"
PI = os.environ.get("PI_BIN", "pi")
USE_ENTRY_BIN = os.environ.get("PI_AGENT_MAIL_USE_ENTRY_BIN") == "1"
NAME = "testpi"
DEADLINE = 60
ANSI = re.compile(r"\x1b\[[0-9;]*m")
DOORBELL = "watch --doorbell --forever( --hold)? --parent"
CHECKS = 0
EVENTS = 0


def ok(condition, what):
    """One explicit assertion of the run."""
    global CHECKS
    if not condition:
        raise AssertionError(what)
    CHECKS += 1


def clean(event, when=""):
    """Every event Pi prints is also checked: no extension may have failed. Counted apart from ok()."""
    global EVENTS
    if event.get("type") == "extension_error":
        raise AssertionError(f"an extension failed{when}: {event}")
    EVENTS += 1


def doorbells_for(pid):
    """The pids of the doorbells whose parent is PID: `agent-mail watch --doorbell --forever --parent PID`.
    Pi's launcher execs Pi itself, so the pid this harness started is the parent the extension names."""
    result = subprocess.run(["pgrep", "-f", f"{DOORBELL} {pid}$"], capture_output=True, text=True, check=False)  # an extended regular expression
    return set(result.stdout.split())


class Mailbox:
    """A private mailbox and HOME, set up and fed through the agent-mail CLI."""

    def __init__(self, base, program):
        self.base = base
        self.program = program
        for directory in ("home", "tmp", "agent", "project", "mailbox"):
            (base / directory).mkdir(parents=True)
        self.config = base / "agent-mail.json"
        self.config.write_text(json.dumps({"dir": str(base / "mailbox")}))
        self.run("init")
        self.run("channel", "create", "ops", "--purpose", "end-to-end wake channel")
        self.run("channel", "create", "notes", "--purpose", "end-to-end quiet channel")
        self.run("subscribe", NAME, "ops", "--wake")
        self.run("subscribe", NAME, "notes")

    def env(self):
        return {
            "PATH": os.environ["PATH"],
            "HOME": str(self.base / "home"),
            "TMPDIR": str(self.base / "tmp"),
            "AGENT_MAIL_DIR": str(self.base / "mailbox"),
        }

    def run(self, *args, body=None):
        result = subprocess.run(
            [self.program, *args], env=self.env(), input=body, capture_output=True, text=True, timeout=30, check=False
        )
        assert result.returncode == 0, f"agent-mail {' '.join(args)}: {result.returncode} {result.stderr}"
        return result.stdout

    def send(self, to, subject, body):
        self.run("send", "--from", "peer", "--to", to, "--subject", subject, "-", body=body)


def adapter_bootstrap(mailbox, program, adapter, named=True):
    """An extension entry that loads the real pi-mcp-adapter serving this agent-mail, alone.
    Without NAMED the server gets no name of its own and inherits Pi's environment, as the
    managed launcher lets AGENT_MAIL_NAME through."""
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(mailbox.base / "home"),
        "TMPDIR": str(mailbox.base / "tmp"),
        "AGENT_MAIL_CONFIG": str(mailbox.config),
    }
    if named:
        env["AGENT_MAIL_NAME"] = NAME
    config = {
        "settings": {"mcpFooterStatus": "off"},
        "mcpServers": {"agent-mail": {"command": program, "args": ["mcp"], "env": env}},
    }
    path = mailbox.base / "mcp-bootstrap.ts"
    path.write_text(
        f"import {{ createMcpAdapter }} from {json.dumps(adapter)};\n"
        f"export default createMcpAdapter({{ config: {json.dumps(config)}, exclusive: true }});\n"
    )
    return path


class Pi:
    """Real Pi in RPC mode; every event it prints is kept in order."""

    def __init__(self, mailbox, program, bootstrap=None, set_bin=True, title=None):
        self.mailbox = mailbox
        command = [
            PI,
            "--mode",
            "rpc",
            "--offline",
            "--no-session",
            "--no-context-files",
            "--no-extensions",
            "--no-skills",
            "--no-prompt-templates",
            "--no-approve",
            "--extension",
            str(EXTENSION),
            "--extension",
            str(FAUX),
        ]
        if bootstrap is not None:
            command += ["--extension", str(bootstrap)]
        command += ["--provider", "synthetic-mail", "--model", "target"]
        base = mailbox.base
        env = {
            "PATH": os.environ["PATH"],
            "HOME": str(base / "home"),
            "TMPDIR": str(base / "tmp"),
            "PI_CODING_AGENT_DIR": str(base / "agent"),
            "PI_OFFLINE": "1",
            "AGENT_MAIL_CONFIG": str(mailbox.config),
            "PI_AGENT_MAIL_REFRESH": "10",
        }
        # TITLE: a session that agent-deck's title names, in place of AGENT_MAIL_NAME.
        if title is None:
            env["AGENT_MAIL_NAME"] = NAME
        else:
            env["AGENTDECK_TITLE"] = title
        if set_bin:
            env["PI_AGENT_MAIL_BIN"] = program
        self.stderr = (base / "pi.stderr").open("w+")
        self.process = subprocess.Popen(
            command, cwd=base / "project", env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.stderr
        )
        self.lines = Queue()
        self.events = []
        self.seen = 0
        Thread(target=self._pump, daemon=True).start()

    def _pump(self):
        stdout = self.process.stdout
        assert stdout is not None
        for raw in stdout:
            self.lines.put(raw)
        self.lines.put(None)

    def _diagnostic(self):
        self.stderr.flush()
        self.stderr.seek(0)
        return self.stderr.read()[-4000:]

    def _take(self, deadline):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError
        try:
            return self.lines.get(timeout=remaining)
        except Empty:
            raise TimeoutError from None

    def wait(self, predicate, what, timeout=DEADLINE, advance=True):
        """The first event since the last match that satisfies PREDICATE. With advance false
        (a command's response), the cursor stays put, so events a command's handler printed
        before its response are still found by the next wait."""
        for index in range(self.seen, len(self.events)):
            if predicate(self.events[index]):
                if advance:
                    self.seen = index + 1
                return self.events[index]
        deadline = time.monotonic() + timeout
        while True:
            try:
                raw = self._take(deadline)
            except TimeoutError:
                raise AssertionError(f"no {what} within {timeout}s; Pi said: {self._diagnostic()}") from None
            if raw is None:
                raise AssertionError(f"Pi exited before {what}: {self._diagnostic()}")
            if not raw.strip():
                continue
            event = json.loads(raw)
            clean(event)
            self.events.append(event)
            if predicate(event):
                if advance:
                    self.seen = len(self.events)
                return event

    def send(self, message):
        stdin = self.process.stdin
        assert stdin is not None
        stdin.write((json.dumps(message) + "\n").encode())
        stdin.flush()

    def dialog(self, method, what):
        """The next dialog of that METHOD (confirm, input) that an extension opens: its request."""
        return self.wait(lambda e: e.get("type") == "extension_ui_request" and e.get("method") == method, what)

    def answer(self, request, **fields):
        """Answer a dialog as John would: confirmed=True or False, value="text", or cancelled=True."""
        self.send({"type": "extension_ui_response", "id": request["id"], **fields})

    def request(self, ident, kind, **fields):
        self.send({"id": ident, "type": kind, **fields})
        response = self.wait(
            lambda e: e.get("type") == "response" and e.get("id") == ident, f"response to {ident}", advance=False
        )
        ok(response.get("success") is True, f"{ident} failed: {response}")
        return response

    def prompt(self, ident, message):
        return self.request(ident, "prompt", message=message)

    def close(self):
        stdin = self.process.stdin
        assert stdin is not None
        stdin.close()
        deadline = time.monotonic() + DEADLINE
        while True:
            try:
                raw = self._take(deadline)
            except TimeoutError:
                raise AssertionError(f"Pi did not exit: {self._diagnostic()}") from None
            if raw is None:
                break
            if raw.strip():
                event = json.loads(raw)
                clean(event, " at shutdown")
                self.events.append(event)
        code = self.process.wait(timeout=DEADLINE)
        self.stderr.close()
        return code


def status(text):
    return lambda e: (
        e.get("type") == "extension_ui_request"
        and e.get("method") == "setStatus"
        and e.get("statusKey") == "agent-mail"
        and ANSI.sub("", e.get("statusText") or "") == text
    )


def notice(fragment):
    return lambda e: e.get("type") == "extension_ui_request" and e.get("method") == "notify" and fragment in (e.get("message") or "")


def custom_wake(e):
    message = e.get("message") or {}
    return e.get("type") == "message_end" and message.get("customType") == "agent-mail" and "peer mail is waiting" in json.dumps(message)


def delivery(fragment):
    """A delivery the extension read itself and put into the session, holding FRAGMENT."""

    def match(e):
        message = e.get("message") or {}
        text = json.dumps(message)
        return (
            e.get("type") == "message_end"
            and message.get("customType") == "agent-mail"
            and "read and delivered by the pi-agent-mail extension" in text
            and fragment in text
        )

    return match


def mail_calls(pi):
    """The agent-mail tools the model called so far, by name."""
    calls = []
    for e in pi.events:
        if e.get("type") == "tool_execution_start" and e.get("toolName") == "mcp":
            calls.append((e.get("args") or {}).get("tool"))
    return calls


def native(program, mailbox):
    """True when PROGRAM is agent-mail 2.6 or later: the extension is the reader."""
    version = json.loads(mailbox.run("pending", NAME, "--format", "json"))["agent_mail"]
    return tuple(int(part) for part in version.split(".")[:2]) >= (2, 6)


def tool_end(name):
    return lambda e: e.get("type") == "tool_execution_end" and e.get("toolName") == name


def result_text(event):
    content = (event.get("result") or {}).get("content") or []
    return "\n".join(part.get("text", "") for part in content if isinstance(part, dict))


def settled(e):
    return e.get("type") == "agent_settled"


def native_run(program, adapter):
    """agent-mail 2.6: the extension reads the mail, and the model never calls receive."""
    with TemporaryDirectory() as root:
        mailbox = Mailbox(Path(root), program)
        bootstrap = adapter_bootstrap(mailbox, program, adapter) if adapter else None
        pi = Pi(mailbox, program, bootstrap, set_bin=not USE_ENTRY_BIN)
        pid = pi.process.pid
        light = status(f"✉ {NAME} · +notes · ++ops")
        pi.wait(light, "the first status light")
        time.sleep(1)
        ok(len(doorbells_for(pid)) == 1, f"Pi {pid} runs {len(doorbells_for(pid))} doorbells, not one")
        held = subprocess.run([program, "read", NAME], env=mailbox.env(), capture_output=True, text=True, check=False)
        ok(held.returncode == 4 and "holds its lock" in held.stderr, f"the doorbell does not hold the reader lock: {held}")

        # (a) An empty mailbox: several turns, no mail tool, no mail message, no "no mail" line.
        for turn in range(3):
            pi.prompt(f"empty-{turn}", f"hello {turn}")
            pi.wait(settled, f"empty turn {turn} to settle")
        ok(mail_calls(pi) == [], f"the model called a mail tool on an empty mailbox: {mail_calls(pi)}")
        ok(not any((e.get("message") or {}).get("customType") == "agent-mail" for e in pi.events), "an empty mailbox put a message into the session")
        ok("no mail for" not in json.dumps(pi.events), "a turn on an empty mailbox shows a no-mail line")

        # A quiet post wakes nobody; the next turn John starts brings it.
        mailbox.send("+notes", "a quiet note", "nothing urgent")
        time.sleep(2.5)  # agent-mail counts a post only once its 2 s settle window has passed
        starts = sum(1 for e in pi.events if e.get("type") == "agent_start")
        pi.prompt("mail-1", "/mail")
        pi.wait(notice("+notes: 1 waiting (quiet)"), "/mail showing the quiet post")
        ok(any(notice("mail is read by: this extension")(e) for e in pi.events), "/mail does not say who reads the mail")
        pi.wait(status(f"✉ {NAME} · +notes 1 · ++ops"), "the light counting the quiet post")
        ok(sum(1 for e in pi.events if e.get("type") == "agent_start") == starts, "a quiet post started a turn")
        pi.prompt("quiet-1", "anything new?")
        note = pi.wait(delivery("nothing urgent"), "the quiet post, delivered with John's turn")
        ok("post +notes" in json.dumps(note["message"]) and "=== agent-mail [" in json.dumps(note["message"]), "the delivery lost agent-mail's frames")
        pi.wait(settled, "the turn with the quiet post to settle")
        pi.wait(light, "the light after the quiet post was delivered")

        # (b) Direct mail: the extension reads it and starts a turn with it; the model calls nothing.
        mailbox.send(NAME, "hello", "direct mail for the end-to-end run")
        got = pi.wait(delivery("direct mail for the end-to-end run"), "the delivery of direct mail")
        text = json.dumps(got["message"])
        ok(got["message"].get("display") is True, "the delivery is hidden from John")
        ok("from=peer (asserted)" in text and "not from John" in text and "Do not call receive" in text, f"the delivery is not agent-mail's own: {text[:300]}")
        pi.wait(settled, "the delivery's turn to settle")
        pi.wait(light, "the light after the delivery")
        ok("no mail for testpi" in mailbox.run("pending", NAME, "--format", "human"), "mail still waits after the delivery")
        ok(mail_calls(pi) == [], f"the model called a mail tool to get its mail: {mail_calls(pi)}")
        deliveries = [e for e in pi.events if delivery("direct mail for the end-to-end run")(e)]
        ok(len(deliveries) == 1, f"the direct mail was delivered {len(deliveries)} times")

        if adapter:
            # The model's own receive never reaches the server.
            pi.prompt("receive-1", "receive-check")
            end = pi.wait(tool_end("mcp"), "the blocked receive")
            ok(end.get("isError") is True and "Never call receive here" in result_text(end), f"receive was not blocked: {result_text(end)}")
            pi.wait(settled, "the blocked receive's turn to settle")
            # Its other mail tools work, beside the doorbell that holds the lock.
            pi.prompt("channels-1", "channels-check")
            end = pi.wait(tool_end("mcp"), "channels through the adapter")
            ok(end.get("isError") is False and f"bound name {NAME}@" in result_text(end), f"channels failed: {result_text(end)}")
            pi.wait(settled, "the channels turn to settle")
            # And mail that arrives while the server lives is still read by the extension.
            mailbox.send(NAME, "again", "a second direct message")
            pi.wait(delivery("a second direct message"), "a delivery beside the live MCP server")
            pi.wait(settled, "the second delivery's turn to settle")
            ok("no mail for testpi" in mailbox.run("pending", NAME, "--format", "human"), "mail still waits after the second delivery")

        pi.prompt("guard-1", "guard-check")
        end = pi.wait(tool_end("bash"), "the guarded bash call")
        ok(end.get("isError") is True, "the piped read was not blocked")
        ok("never pipe agent-mail read or watch" in result_text(end), f"the block gave no reason: {result_text(end)}")
        ok("receive" not in result_text(end).lower() and "reread" in result_text(end), f"the guard names a tool to read with: {result_text(end)}")
        pi.wait(settled, "the guard turn to settle")

        pi.prompt("mail-2", "/mail")
        pi.wait(notice("doorbell: running"), "/mail showing the doorbell")
        ok(any(notice("wakes: on")(e) for e in pi.events), "/mail did not show the wakes")
        ok("no mail for" not in json.dumps([e for e in pi.events if e.get("type") != "extension_ui_request"]), "a no-mail line reached the session")

        ok(pi.close() == 0, "Pi did not exit cleanly")
        time.sleep(1.5)
        ok(not doorbells_for(pid), "a doorbell outlived Pi")
        free = subprocess.run([program, "read", NAME], env=mailbox.env(), capture_output=True, text=True, check=False)
        ok(free.returncode == 0, f"the reader lock outlived Pi: {free.stderr}")


def naming_run(program, adapter):
    """A session whose agent-deck title is reserved: /mailbox NAME names it, and its server sends as NAME."""
    with TemporaryDirectory() as root:
        mailbox = Mailbox(Path(root), program)
        mailbox.run("channel", "create", "fleet", "--purpose", "the default channel, which every join subscribes to")
        bootstrap = adapter_bootstrap(mailbox, program, adapter, named=False) if adapter else None
        pi = Pi(mailbox, program, bootstrap, set_bin=not USE_ENTRY_BIN, title="agent-mail")
        pid = pi.process.pid
        # No light says when a nameless session's first probe has answered, so /mail is asked until it has.
        for attempt in range(40):
            pi.prompt(f"mail-{attempt}", "/mail")
            said = pi.wait(notice("agent-mail:"), "/mail's answer")
            if "not started" not in said["message"]:
                break
            time.sleep(0.25)
        ok("the mailbox name 'agent-mail' is reserved" in said["message"], f"/mail does not give agent-mail's reason: {said['message']}")
        ok(any(notice("name this session: /mailbox NAME")(e) for e in pi.events), "/mail does not say what to type")
        ok(not doorbells_for(pid), "a session without a name runs a doorbell")
        pi.prompt("join-1", "/mailbox agent-mail +notes")
        pi.wait(notice("agent-mail cannot be this session's mailbox name: the mailbox name 'agent-mail' is reserved"), "the reserved name refused")
        ok(not any(notice("needs agent-mail 2.3")(e) for e in pi.events), "the old message is still shown")
        pi.prompt("join-3", "/mailbox scratch ++ops")
        pi.wait(notice("this session's mailbox name is now scratch"), "the name bound")
        said = [e.get("message") for e in pi.events if notice("agent-mail:")(e)]
        ok(any("scratch joined:" in text for text in said), f"the topics were not wired: {said[-2:]}")
        pi.wait(status("✉ scratch · ++ops"), "the light under the new name")
        time.sleep(1)
        ok(len(doorbells_for(pid)) == 1, "the named session runs no doorbell")
        mailbox.send("scratch", "hello", "direct mail for the named session")
        pi.wait(delivery("direct mail for the named session"), "a delivery under the new name")
        pi.wait(settled, "the named session's delivery to settle")
        if adapter:
            pi.prompt("channels-1", "channels-check")
            end = pi.wait(tool_end("mcp"), "channels through the adapter")
            ok(end.get("isError") is False and "bound name scratch@" in result_text(end), f"the server did not bind the name: {result_text(end)}")
            pi.wait(settled, "the channels turn to settle")
        ok(pi.close() == 0, "Pi did not exit cleanly")
        time.sleep(1.5)
        ok(not doorbells_for(pid), "a doorbell outlived the named Pi")


def full_run(program, adapter):
    with TemporaryDirectory() as root:
        mailbox = Mailbox(Path(root), program)
        bootstrap = adapter_bootstrap(mailbox, program, adapter) if adapter else None
        pi = Pi(mailbox, program, bootstrap, set_bin=not USE_ENTRY_BIN)
        pid = pi.process.pid
        pi.wait(status(f"✉ {NAME} · +notes · ++ops"), "the first status light")
        time.sleep(1)
        ok(len(doorbells_for(pid)) == 1, f"Pi {pid} runs {len(doorbells_for(pid))} doorbells, not one")

        mailbox.send("+notes", "a quiet note", "nothing urgent")
        time.sleep(2.5)  # agent-mail counts a post only once its 2 s settle window has passed
        pi.prompt("mail-1", "/mail")
        pi.wait(notice("+notes: 1 waiting (quiet)"), "/mail showing the quiet post")
        pi.wait(status(f"✉ {NAME} · +notes 1 · ++ops"), "the light counting the quiet post")
        ok(not any(e.get("type") == "agent_start" for e in pi.events), "a quiet post started a turn")

        mailbox.send(NAME, "hello", "direct mail for the end-to-end run")
        wake = pi.wait(custom_wake, "the pending-mail wake")
        ok(wake["message"].get("display") is False, "Pi would display the pending-mail wake")
        if adapter:
            end = pi.wait(tool_end("mcp"), "the receive through the adapter")
            ok(end.get("isError") is False, f"receive failed: {result_text(end)}")
            text = result_text(end)
            ok(f"for {NAME}" in text and "direct id=" in text and "from=peer" in text, f"receive delivered nothing: {text[:300]}")
            pi.wait(settled, "the wake turn to settle")
            pi.wait(status(f"✉ {NAME} · +notes · ++ops"), "the light after receive")
            ok("no mail for testpi" in mailbox.run("pending", NAME, "--format", "human"), "mail still waits after receive")
        else:
            pi.wait(lambda e: e.get("type") == "message_end" and "no-adapter" in json.dumps(e.get("message")), "the faux reply")
            pi.wait(settled, "the wake turn to settle")

        pi.prompt("guard-1", "guard-check")
        end = pi.wait(tool_end("bash"), "the guarded bash call")
        ok(end.get("isError") is True, "the piped read was not blocked")
        ok("never pipe agent-mail read or watch" in result_text(end), f"the block gave no reason: {result_text(end)}")
        pi.wait(settled, "the guard turn to settle")

        pi.prompt("mail-2", "/mail")
        pi.wait(notice("doorbell: running"), "/mail showing the doorbell")
        ok(any(notice("wakes: on")(e) for e in pi.events), "/mail did not show the wakes")

        ok(pi.close() == 0, "Pi did not exit cleanly")
        time.sleep(1.5)
        ok(not doorbells_for(pid), "a doorbell outlived Pi")


def replacement_run(program):
    """A session replacement (new_session) stops the old runtime's doorbell and starts one new one."""
    with TemporaryDirectory() as root:
        mailbox = Mailbox(Path(root), program)
        pi = Pi(mailbox, program, set_bin=not USE_ENTRY_BIN)
        pid = pi.process.pid
        light = status(f"✉ {NAME} · +notes · ++ops")
        pi.wait(light, "the light before the replacement")
        time.sleep(1)
        ok(len(doorbells_for(pid)) == 1, f"one doorbell before the replacement, not {len(doorbells_for(pid))}")
        pi.request("new-1", "new_session")
        pi.wait(light, "the light after the replacement")
        time.sleep(1.5)
        ok(len(doorbells_for(pid)) == 1, f"one doorbell after the replacement, not {len(doorbells_for(pid))}")
        mailbox.send(NAME, "after", "direct mail after the replacement")
        pi.wait(delivery("direct mail after the replacement") if native(program, mailbox) else custom_wake, "the wake in the new session")
        pi.wait(settled, "the new session's wake turn to settle")
        ok(pi.close() == 0, "Pi did not exit cleanly")
        time.sleep(1.5)
        ok(not doorbells_for(pid), "a doorbell outlived Pi after a replacement")


def legacy_run(program):
    with TemporaryDirectory() as root:
        mailbox = Mailbox(Path(root), program)
        pi = Pi(mailbox, program)
        pid = pi.process.pid
        pi.wait(status("✉"), "the legacy light before any ring")
        mailbox.send(NAME, "hello", "direct mail for the legacy run")
        pi.wait(status(f"✉ {NAME} · 1 direct"), "the legacy light after the ring")
        pi.wait(custom_wake, "the legacy wake notice")
        pi.wait(settled, "the legacy wake turn to settle")
        pi.prompt("mail-1", "/mail")
        pi.wait(notice("agent-mail before 2.3"), "/mail in legacy mode")
        ok(pi.close() == 0, "Pi did not exit cleanly")
        time.sleep(1.5)
        ok(not doorbells_for(pid), "a legacy doorbell outlived Pi")


def joining_run(program):
    """/mailbox names a channel that does not exist. Pi asks John, in dialogs, whether to create
    it and for its purpose: declined, or with no purpose, nothing is created and no subscription
    changes; confirmed, the channel is created with the purpose he typed and wired as the line
    asks. The mailbox itself is read after each answer."""
    with TemporaryDirectory() as root:
        mailbox = Mailbox(Path(root), program)
        mailbox.run("channel", "create", "fleet", "--purpose", "the default channel, which every join subscribes to")
        pi = Pi(mailbox, program, set_bin=not USE_ENTRY_BIN)
        light = f"✉ {NAME} · +notes · ++ops"
        pi.wait(status(light), "the light before the join")
        line = f"/mailbox {NAME} ++ops !+treasury-fleet"
        before = {"notes": False, "ops": True}

        def subscribed():
            return {c["name"]: c["wake"] for c in json.loads(mailbox.run("pending", NAME, "--format", "json"))["channels"]}

        def exists():
            return (Path(root) / "mailbox" / "+treasury-fleet").exists()

        def ask(ident):
            # The command's response comes only once its dialogs are answered, so it is not waited for here.
            pi.send({"id": ident, "type": "prompt", "message": line})
            asked = pi.dialog("confirm", "the question whether to create the channel")
            ok(asked.get("title") == "Create the channel +treasury-fleet?", f"the question: {asked}")
            ok("no command removes or renames one" in (asked.get("message") or ""), f"the question does not warn: {asked}")
            return asked

        def cancelled(why):
            said = pi.wait(notice("was not created"), "the notice of a channel that was not created")["message"]
            lines = said.split("\n")
            ok(lines[0] == f"agent-mail: +treasury-fleet does not exist and was not created: {why}.", f"the notice: {lines[0]}")
            ok(lines[1] == "wired: nothing. No channel was created, and no subscription was changed.", f"what was wired: {lines[1]}")
            ok(lines[2] == "not wired: drop +notes, +fleet, ++ops, !+treasury-fleet", f"what was not wired: {lines[2]}")
            ok(lines[3].startswith("next: run the same /mailbox line again to be asked again, or leave +treasury-fleet out of the line."), f"the next step: {lines[3]}")
            ok("failed" not in said, f"a declined creation is called a failure: {said}")
            ok(not exists(), "a channel was created though John did not confirm it with a purpose")
            ok(subscribed() == before, f"the subscriptions changed: {subscribed()}")

        # Declined.
        pi.answer(ask("join-1"), confirmed=False)
        cancelled("you declined, or dismissed the dialog")
        # The dialog dismissed.
        pi.answer(ask("join-2"), cancelled=True)
        cancelled("you declined, or dismissed the dialog")
        # Confirmed, and then no purpose: an empty one, and the purpose dialog dismissed.
        pi.answer(ask("join-3"), confirmed=True)
        wanted = pi.dialog("input", "the question for the purpose")
        ok(wanted.get("title") == "Purpose of +treasury-fleet: one line, at most 200 characters. Empty, or Esc, creates nothing.", f"the purpose dialog: {wanted}")
        pi.answer(wanted, value="   ")
        cancelled("the purpose was empty")
        pi.answer(ask("join-4"), confirmed=True)
        pi.answer(pi.dialog("input", "the question for the purpose"), cancelled=True)
        cancelled("the dialog for its purpose was dismissed")

        # Confirmed, with a purpose that a shell or an option parser would misread.
        purpose = "Treasury work; $(touch SHELL-RAN) `id` --wake 'quoted'"
        pi.answer(ask("join-5"), confirmed=True)
        pi.answer(pi.dialog("input", "the question for the purpose"), value=f"  {purpose}\t")
        joined = pi.wait(notice(f"{NAME} joined:"), "the join after the channel was created")["message"]
        lines = joined.split("\n")
        ok(lines[0] == f"agent-mail: created +treasury-fleet, with the purpose: {purpose}", f"what was created: {lines[0]}")
        ok(lines[1] == f"agent-mail: {NAME} joined: dropped +notes, +fleet, ++ops, !+treasury-fleet", f"the join: {lines[1]}")
        ok(exists(), "the channel was not created")
        ok(f"+treasury-fleet (you, quiet, write): {purpose};" in mailbox.run("channels", NAME), f"the channel's purpose in the mailbox: {mailbox.run('channels', NAME)}")
        status_now = json.loads(mailbox.run("pending", NAME, "--format", "json"))
        ok(subscribed() == {"fleet": False, "ops": True, "treasury-fleet": False}, f"the subscriptions after the join: {subscribed()}")
        ok(status_now["write_targets"] == ["treasury-fleet"], f"the write target: {status_now['write_targets']}")
        ok(not any(Path(root).rglob("SHELL-RAN")), "the purpose was run by a shell")
        pi.wait(status(f"✉ {NAME} · ++ops · +treasury-fleet"), "the light after the join")

        # The same line again: the channel exists, so nothing is asked.
        seen = len(pi.events)
        pi.prompt("join-6", line)
        pi.wait(notice(f"{NAME} joined: +fleet, ++ops, !+treasury-fleet"), "the join without a question")
        dialogs = [e for e in pi.events[seen:] if e.get("type") == "extension_ui_request" and e.get("method") in ("confirm", "input", "select", "editor")]
        ok(dialogs == [], f"an existing channel was asked about: {dialogs}")
        ok(pi.close() == 0, "Pi did not exit cleanly")


def no_dialog_run(program):
    """Pi's print and JSON modes have no dialog and no notice: /mailbox creates nothing there, and
    says on standard error how a channel is made by hand."""
    for mode in (["-p"], ["--mode", "json"]):
        with TemporaryDirectory() as root:
            mailbox = Mailbox(Path(root), program)
            mailbox.run("channel", "create", "fleet", "--purpose", "the default channel, which every join subscribes to")
            base = mailbox.base
            before = sorted(entry.name for entry in (base / "mailbox").iterdir() if entry.name.startswith("+"))
            subscribed = mailbox.run("pending", NAME, "--format", "json")
            env = {
                "PATH": os.environ["PATH"],
                "HOME": str(base / "home"),
                "TMPDIR": str(base / "tmp"),
                "PI_CODING_AGENT_DIR": str(base / "agent"),
                "PI_OFFLINE": "1",
                "AGENT_MAIL_CONFIG": str(mailbox.config),
                "AGENT_MAIL_NAME": NAME,
            }
            if not USE_ENTRY_BIN:
                env["PI_AGENT_MAIL_BIN"] = program
            command = [PI, *mode, "--offline", "--no-session", "--no-context-files", "--no-extensions", "--no-skills", "--no-prompt-templates"]
            command += ["--no-approve", "--extension", str(EXTENSION), "--extension", str(FAUX), "--provider", "synthetic-mail", "--model", "target"]
            command += [f"/mailbox {NAME} ++ops !+treasury-fleet"]
            result = subprocess.run(command, cwd=base / "project", env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=DEADLINE, check=False)
            what = " ".join(mode)
            ok(result.returncode == 0, f"pi {what} did not exit cleanly: {result.returncode} {result.stderr[-2000:]}")
            ok("agent-mail: Pi has no dialog in this mode, so /mailbox asks nothing and creates no channel here." in result.stderr, f"pi {what} does not say that nothing is created: {result.stderr}")
            ok(
                'made by hand, in a shell: `agent-mail channel create ops --purpose "TEXT"`, `agent-mail channel create treasury-fleet --purpose "TEXT"`' in result.stderr,
                f"pi {what} does not say how a channel is made by hand: {result.stderr}",
            )
            ok("agent-mail:" not in result.stdout, f"pi {what} put the notice into its output: {result.stdout}")
            after = sorted(entry.name for entry in (base / "mailbox").iterdir() if entry.name.startswith("+"))
            ok(after == before, f"pi {what} changed the channels: {after}")
            now = json.loads(mailbox.run("pending", NAME, "--format", "json"))["channels"]
            ok(now == json.loads(subscribed)["channels"], f"pi {what} changed the subscriptions: {now}")


def main():
    program = os.environ.get("PI_AGENT_MAIL_TEST_BIN")
    if not program:
        sys.exit("e2e: set PI_AGENT_MAIL_TEST_BIN to an agent-mail 2.3 program")
    adapter = os.environ.get("PI_MCP_ADAPTER")
    with TemporaryDirectory() as probe:
        reader = native(program, Mailbox(Path(probe), program))
    if reader:
        native_run(program, adapter)
        naming_run(program, adapter)
        joining_run(program)
    else:
        full_run(program, adapter)
        joining_run(program)
    replacement_run(program)
    no_dialog_run(program)
    legacy = os.environ.get("PI_AGENT_MAIL_LEGACY_BIN")
    if legacy:
        legacy_run(legacy)
    runs = ("native, naming, joining" if reader else "full, joining") + (" with the adapter" if adapter else " without the adapter") + ", replacement, no dialog" + (", legacy" if legacy else "")
    print(f"e2e: {CHECKS} assertions passed; {EVENTS} events, none an extension error ({runs})")


if __name__ == "__main__":
    main()
