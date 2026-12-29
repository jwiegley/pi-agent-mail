# pi-agent-mail: the extension as the reader

Date: 2026-12-29. Written for John's goal of that day: in Pi the model never
calls agent-mail's `receive`, and `/mailbox NAME` works when the agent-deck
title is reserved or missing. This replaces goal 2 and the first non-goal of
`2026-11-04-pi-agent-mail-design.md`; the rest of that design stands.

## What changes

Until now the extension rang and the model read: a wake notice named the
`receive` tool, and the agent-mail skill told every session to call `receive`
at the start of each turn. An empty mailbox therefore cost a tool call and a
"no mail for NAME" line in every turn. Now the extension reads, with
agent-mail 2.6.0 or later:

- **Nothing waits:** nothing happens. No turn, no tool call, no chat line.
- **Mail rings while Pi is idle:** the extension runs
  `agent-mail read NAME --handover`, puts the delivery (agent-mail's own list
  line, banner and frames, under one fixed line of its own) into the session
  as a custom message, and starts a turn with it.
- **A turn starts** (John's prompt, or another extension's): the extension
  asks `pending NAME --format json`; when anything waits, quiet posts and
  broadcasts included, it reads and adds the delivery to that run. Its own
  delivery message starts a run without a second check.
- **The model calls `receive` anyway:** the extension blocks the call before
  it reaches the MCP server and says why.

With agent-mail older than 2.6.0 the extension behaves as before (a notice,
and the model reads), since `--handover` does not exist there.

## Who holds the reader lock, and when

agent-mail's rule is one reader per name per host, kept by a flock on
`<runtime dir>/<dirkey>-<name>.reader`. Before 2.6.0 the session's MCP server
took it at start and kept it for life, so nothing else in the session could
read. In 2.6.0 the lock belongs to a *session*: the process that started the
reader. A holder writes `pid@host session SPID` into the lock file, and a
process whose own session is SPID passes as a member.

- **The owner.** The extension's doorbell runs with `--hold`: it takes the
  lock for the session `--parent` names (Pi's process) and keeps it while it
  runs. Another session with the same name on the host, in any harness, is
  refused as before (`not_reader`); a doorbell that meets a foreign holder
  exits with status 4 and the light says so.
- **The members.** The extension's own `read`, `subscribe` and `unsubscribe`
  runs and the session's MCP server are children of the same Pi process, so
  each passes as a member. Whichever of them starts first and finds the lock
  free takes it and names the same session, so the order never matters.
- **One at a time.** Every action that claims mail or writes the reader state
  holds a second, short flock, `<dirkey>-<name>.turn`, for its duration. The
  extension and the server therefore never read at once.
- **Other harnesses** are unchanged: Claude's `agent-mail read` from a shell
  is not a child of the server's parent, so it is still refused.

The model's `send`, `pending` and `channels` need no lock; its `subscribe`,
`unsubscribe` and `reread` take a turn as a member.

## How no mail is lost

- Mail stays unclaimed in the mailbox until the moment the extension can hand
  it to Pi. While Pi is busy, a dialog is open or John has a draft, nothing is
  read; the wake is deferred as before and checked again when Pi settles.
  During a reload, a restart or while Pi is not running, mail simply waits;
  the doorbell's slot makes it ring again for the next runtime.
- `read --handover` is a two-step delivery. agent-mail prints
  `agent-mail: delivery N bytes, M more waiting`, then exactly N bytes, and
  waits up to 30 s for the line `ok` on its standard input. The extension
  writes `ok` only after `pi.sendMessage` (or the turn-start hook) has taken
  the text. Without `ok` (Pi died, became busy, the send threw, the run was
  aborted) every claim goes back and nothing is committed, so the mail is
  delivered again later. A death between the send and the `ok` can show a
  batch twice; it can never drop one.
- A delivered batch is archived by agent-mail as always, so `reread` works.
- A foreign lock holder, a timeout or a refused read leaves the mail waiting;
  the light goes stale, `/mail` says what happened, and the next ring or tick
  tries again. The model is never asked to read instead.

## `/mailbox NAME` without a usable title

agent-mail resolves a session's name from `--name`, `AGENT_MAIL_NAME`, then
agent-deck's title. A title such as `agent-mail` is reserved and binds
nothing; the extension used to report that as "no mailbox name".

- `/mail` and `/mailbox` now print agent-mail's own problem text and the line
  to type.
- With no name from agent-mail, `/mailbox NAME [+topic ...]` binds NAME:
  `agent-mail taken NAME --parent <Pi pid>` checks the grammar, the reserved
  names, a member record published on another host, a reader lock held by
  another session, and a live doorbell of another process. A free name is
  bound by setting `AGENT_MAIL_NAME` in Pi's own environment, which the
  extension's runs and the MCP server (through the managed launcher's inherit
  list) both read, so the server sends under the same name.
- The binding is persisted as a custom entry (`agent-mail-name`) in the Pi
  session, so `/reload`, `/resume` and a restart of Pi restore it. At each
  start the extension first asks agent-mail without the binding: a title that
  has since become valid wins, and the stored binding is ignored.
- When the title gives a valid name, NAME must still equal it.
- An MCP server that started before the binding has no name; `/mailbox` says
  to run `/reload` when it saw such a call.

## Calls made

- The delivery is displayed as one dim line of counts (John, 2026-12-29: a
  column of `receive` calls in the chat is what he never wants to see again);
  Pi's expand key shows the whole message. The old wake banner stayed hidden.
- `/mail pause` stops wakes only; a turn John starts still gets its mail.
- A turn start delivers held channel posts too, as the model's `receive` did.
