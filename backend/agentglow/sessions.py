"""Session status feed: one plain status per Claude Code session, for voice assistants, menu bars and scripts.

Fed by the same hook payloads as the 3D scene (`Hub.ingest_hook`), after the adapter has handled them, so it reuses
the adapter's session title and live subagents. Served (server.py) as `GET /v1/ws` (WebSocket: snapshot, then
transitions; the documented consumer path), `GET /v1/sessions` (snapshot) and `GET /v1/sessions/stream` (SSE of
transitions). Contract: docs/SPEC.md "Session feed". This module owns the wire shapes (version VERSION), built only by
`session_shape` / `transition_shape`; a future hub pooling several machines keys sessions by (host, session_id):

Session  {session_id, host, title, cwd_name, state, since, last_message, needs}
  host          str        machine name: AGENTGLOW_HOSTNAME, else socket.gethostname()
  title         str|null   /rename title, else Claude Code's auto title (scrubbed, max 60)
  cwd_name      str|null   basename of the session's working directory
  state         str        one of STATES
  since         int        epoch ms of the last state change
  last_message  str|null   last assistant reply, redacted, one line, max 500 (null unless final capture + allowed)
  needs         str|null   notification text while state == needs_you (redacted, max 200)
Message  {id, session_id, host, role, text, at}
  id            str        "<epoch>-m<seq>": resume after it (GET .../messages?after=, WS `resume` `messages_after`)
  role          str        "user" (a UserPromptSubmit prompt: typed, or sent by a bridge such as `claude --resume <id>`)
                           or "assistant" (the main agent's final reply: Stop / StopFailure / SubagentStop without an
                           agent_id)
  text          str        full text, secrets redacted, line breaks kept (markdown), max scrub.MESSAGE_MAX chars
  at            int        epoch ms
Transition {id, session_id, host, title, cwd_name, from, to, at, last_message?, needs?}
  id            str        "<epoch>-<seq>": resume after it (WS `resume`, SSE Last-Event-ID); same server instance only
  from / to     str|null / str   previous state (null: first seen) / new state
  at            int        epoch ms
  last_message  str        on to == done / failed, when allowed
  needs         str        on to == needs_you
Removed {type: "removed", id, session_id, host, title, cwd_name, from, at, reason}
  the session left the list (its messages with it); same id sequence and replay as transitions
  reason        str        "dismissed" (DELETE /v1/sessions/{id}) or "expired" (ended for ended_keep_ms, no hook for
                           FORGET_MS, or evicted beyond max_sessions). A later hook of the session lists it again.

States (`STATES`):
- `idle`: known but nothing running: just started (SessionStart), interrupted (an `idle_prompt` notification while
  working: Esc fires no Stop), or working but silent for `idle_ms` (terminal closed without SessionEnd).
- `working`: a prompt, tool call or subagent start was seen and the turn has not settled.
- `done`: Stop, then no prompt / tool / subagent activity for `done_ms` (AGENTGLOW_DONE_AFTER_S, default 3), and
  no background task of the session still running (Stop's `background_tasks`, else the adapter's open subagents).
  A SubagentStop also restarts the window (Claude Code then wakes the main agent with the result).
  A Stop that is followed by more work within the window never says done.
- `needs_you`: a `permission_prompt` / `elicitation_dialog` / `agent_needs_input` notification; `needs` holds its
  text. Any later activity, Stop or prompt leaves it.
- `failed`: StopFailure (an API error ended the turn), at once.
- `ended`: SessionEnd, or the reaper found its Claude Code process gone. Kept for `ended_keep_ms`
  (AGENTGLOW_ENDED_KEEP_MIN, default 10), then removed.

Liveness reaping (`reap`, every `reap_ms`; 0 = off, `agentglow serve` turns it on: AGENTGLOW_SESSION_REAP_S, default
30): Claude Code writes one `<pid>.json` per running session to `~/.claude/sessions` (CLAUDE_CONFIG_DIR/sessions),
with `sessionId` and `pid`. A session of this host that is in no such file with a live pid and has had no hook for
`reap_ms` is ended. No sessions dir (not a Claude Code machine), or a file that does not parse (being written): no
reaping that round. Only sessions whose `host` is this machine's are reaped (a hub pooling machines must not end the
others'). Only the `.json` files are read, never the `.key` files next to them.

Message history: the last MAX_MESSAGES messages per session, in memory, dropped with the session.

Privacy: payloads arrive scrubbed (`scrub.scrub_hook`); the prompt is in them (`agentglow_prompt`) only with prompt
capture on (`capture_prompts`, AGENTGLOW_CAPTURE_PROMPTS=1 on a loopback bind, see cli.py) and only then becomes a user
message. The assistant's final text (`last_message`, assistant messages) is kept only when `capture_finals` is on
(AGENTGLOW_CAPTURE_FINALS=1 or AGENTGLOW_CAPTURE_PROMPTS=1, see cli.py): `last_message` redacted and shortened
(`scrub.final_text`), messages redacted in full (`scrub.message_text`). The server further strips both from responses
to callers without the ingest key when one is configured. Notification text is Claude Code's own wording, redacted and
capped.
"""
from __future__ import annotations

import asyncio
import json
import os
import socket
import sys
import time
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .claude_code import NEEDS_TYPES
from .scrub import decision_text, final_text, message_text, session_title

VERSION = 1
STATES = ("working", "done", "needs_you", "failed", "idle", "ended")
DONE_AFTER_S = 3.0  # default AGENTGLOW_DONE_AFTER_S: quiet time after Stop before a session counts as done
ACTIVITY = {"UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "SubagentStart"}
BG_DONE = {"completed", "done", "failed", "killed", "stopped", "cancelled", "canceled", "error"}
NEEDS_MAX = 200
MAX_SESSIONS = 64
MAX_TRANSITIONS = 1000  # replay buffer of the stream
ENDED_KEEP_MIN = 10.0  # default AGENTGLOW_ENDED_KEEP_MIN: an ended session stays listed this long
REAP_S = 30.0  # default AGENTGLOW_SESSION_REAP_S of `agentglow serve`: how often dead sessions are looked for
FORGET_MS = 24 * 3600_000  # a session with no hook this long is dropped from the list
MAX_MESSAGES = 200  # message history kept per session


def done_ms_from_env() -> int:
    try:
        v = float(os.environ.get("AGENTGLOW_DONE_AFTER_S") or DONE_AFTER_S)
    except ValueError:
        v = DONE_AFTER_S
    return int(max(0.0, v) * 1000)


def ended_keep_ms_from_env() -> int:
    try:
        v = float(os.environ.get("AGENTGLOW_ENDED_KEEP_MIN") or ENDED_KEEP_MIN)
    except ValueError:
        v = ENDED_KEEP_MIN
    return int(max(0.0, v) * 60_000)


def claude_sessions_dir() -> Path:
    """Where Claude Code lists its running sessions (one `<pid>.json` each)."""
    return Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude") / "sessions"


def pid_alive(pid: int) -> bool:
    """The process exists (signal 0: nothing is sent). On Windows os.kill would terminate it, so a listed session
    counts as alive there (Claude Code removes the file when it exits)."""
    if pid <= 0:
        return False
    if sys.platform == "win32":
        return True
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True  # exists, owned by someone else
    except OSError:
        return False
    return True


def live_session_ids(d: Path, alive: Callable[[int], bool] = pid_alive) -> set[str] | None:
    """Session ids of the running Claude Code processes listed in `d`; None when `d` is missing or a file does not
    parse (then nothing is reaped). A file whose `pidDomain` is not this platform cannot be checked: counted alive."""
    if not d.is_dir():
        return None
    ids: set[str] = set()
    for f in d.glob("*.json"):  # never the `.key` files
        try:
            o = json.loads(f.read_text(encoding="utf-8"))
        except FileNotFoundError:
            continue  # removed meanwhile: that process exited
        except (OSError, ValueError):
            return None
        if not isinstance(o, dict) or not isinstance(o.get("sessionId"), str):
            continue
        pid, dom = o.get("pid"), o.get("pidDomain")
        if isinstance(dom, str) and dom and dom != sys.platform:
            ids.add(o["sessionId"])
        elif isinstance(pid, int) and alive(pid):
            ids.add(o["sessionId"])
    return ids


@dataclass
class _S:
    id: str
    state: str
    since: int
    last: int  # last hook of any kind
    act: int  # last activity (prompt / tool / subagent start), the done debounce counts from here
    cwd_name: str = ""
    title: str = ""
    host: str = ""  # the machine the session runs on (this server's host for hooks it receives)
    scope: str | None = None
    run_id: str | None = None
    stopped: bool = False  # a Stop / StopFailure was seen and no prompt since
    bg: set | None = None  # background task ids Stop listed as running (None: Stop sent no list)
    last_message: str | None = None
    needs: str | None = None
    needs_type: str | None = None



def hostname() -> str:
    """This machine's name for the `host` field: AGENTGLOW_HOSTNAME, else the OS hostname (scrubbed, max 60).
    Not AGENTGLOW_HOST, which is already `agentglow serve`'s bind address."""
    return session_title(os.environ.get("AGENTGLOW_HOSTNAME") or socket.gethostname()) or "localhost"


def session_shape(s: _S, host: str, finals: bool) -> dict:
    """The wire shape of one session (see the module docstring)."""
    return {"session_id": s.id, "host": s.host or host, "title": s.title or None, "cwd_name": s.cwd_name or None,
            "state": s.state, "since": s.since, "last_message": s.last_message if finals else None,
            "needs": s.needs if s.state == "needs_you" else None}


def message_shape(m: dict, event_id: str) -> dict:
    """The wire shape of one stored message (see the module docstring): no seq / scope / run_id."""
    return {"id": event_id, **{k: m[k] for k in ("session_id", "host", "role", "text", "at")}}


def transition_shape(t: dict, event_id: str, finals: bool) -> dict:
    """The wire shape of one stored transition or removal (see the module docstring): no seq / scope / run_id."""
    if t.get("type") == "removed":
        return {"type": "removed", "id": event_id,
                **{k: t[k] for k in ("session_id", "host", "title", "cwd_name", "from", "at", "reason")}}
    out = {"id": event_id, **{k: t[k] for k in ("session_id", "host", "title", "cwd_name", "from", "to", "at")}}
    if finals and t.get("last_message"):
        out["last_message"] = t["last_message"]
    if t.get("needs"):
        out["needs"] = t["needs"]
    return out


@dataclass(eq=False)
class FeedSub:
    queue: asyncio.Queue = field(default_factory=lambda: asyncio.Queue(maxsize=1000))


class SessionFeed:
    def __init__(self, capture_finals: bool = False, done_ms: int | None = None, idle_ms: int = 10 * 60_000,
                 max_sessions: int = MAX_SESSIONS, capture_prompts: bool = False,
                 max_messages: int = MAX_MESSAGES, reap_ms: int = 0, ended_keep_ms: int | None = None,
                 sessions_dir: Path | None = None, alive: Callable[[int], bool] = pid_alive) -> None:
        self.capture_finals = capture_finals
        self.capture_prompts = capture_prompts
        self.host = hostname()
        self.done_ms = done_ms if done_ms is not None else done_ms_from_env()
        self.idle_ms = idle_ms
        self.max_sessions = max_sessions
        self.sessions: OrderedDict[str, _S] = OrderedDict()  # least recently active first
        self.transitions: deque[dict] = deque(maxlen=MAX_TRANSITIONS)
        self.epoch = format(time.time_ns(), "x")
        self.seq = 0
        self.subs: set[FeedSub] = set()
        self.max_messages = max_messages
        self.messages: dict[str, deque[dict]] = {}  # session id -> its last max_messages messages
        self.mseq = 0
        # liveness reaping (module docstring): 0 = off
        self.reap_ms = reap_ms
        self.reap_at = 0
        self.ended_keep_ms = ended_keep_ms if ended_keep_ms is not None else ended_keep_ms_from_env()
        self.sessions_dir = sessions_dir
        self.alive = alive

    # ------------------------------------------------------------------ input
    def hook(self, p: dict, now: int, scope: str | None = None, info: Callable[[str], tuple] | None = None) -> None:
        """One scrubbed hook payload (no prompt). `info(session_id)` -> (title, run_id, open subagent ids), from the
        Claude Code adapter."""
        if not isinstance(p, dict):
            return
        sid = str(p.get("session_id") or "default")
        ev = str(p.get("hook_event_name") or "")
        s = self.sessions.get(sid)
        if s is None:
            if ev in ("SessionEnd", ""):
                return
            s = self.sessions[sid] = _S(sid, "", now, now, now, host=self.host)
            while len(self.sessions) > self.max_sessions:
                self._drop(next(iter(self.sessions)), now, "expired")
        self.sessions.move_to_end(sid)
        s.last = now
        if scope:
            s.scope = scope
        if p.get("cwd"):
            s.cwd_name = session_title(os.path.basename(str(p["cwd"]).rstrip("/\\")))
        self._info(s, info)
        self._message(s, ev, p, now)

        if ev in ACTIVITY:
            s.act = now
            if ev == "UserPromptSubmit":
                s.stopped, s.bg = False, None
                self._to(s, "working", now)
            elif not s.stopped or s.state in ("needs_you", "idle"):
                self._to(s, "working", now)
        elif ev == "SubagentStop":  # restarts the quiet window: a background agent's report opens a new turn next
            s.act = now
            if s.bg is not None:
                s.bg.discard(str(p.get("agent_id") or ""))
        elif ev == "Stop":
            s.stopped, s.act = True, now
            s.bg = self._running(p.get("background_tasks"))
            self._final(s, p)
            if s.state in ("needs_you", "idle", "failed", "ended", ""):
                self._to(s, "working", now)
        elif ev == "StopFailure":
            s.stopped, s.act, s.bg = True, now, None
            self._final(s, p)
            self._to(s, "failed", now)
        elif ev == "Notification":
            kind = str(p.get("notification_type") or "")
            if kind in NEEDS_TYPES:
                s.needs = decision_text(p.get("message"), NEEDS_MAX) or "needs your input"
                s.needs_type = kind
                self._to(s, "needs_you", now, force=True)
            elif kind == "idle_prompt" and s.state == "working" and not s.stopped:
                self._to(s, "idle", now)  # interrupted (Esc fires no Stop): waiting for the user, nothing finished
        elif ev == "SessionEnd":
            self._to(s, "ended", now)
        elif ev == "SessionStart" and s.state in ("", "ended"):
            s.stopped, s.bg = False, None
            self._to(s, "idle", now)
        if s.state == "":
            self._to(s, "working" if ev not in ("Notification",) else "idle", now)

    def tick(self, now: int, info: Callable[[str], tuple] | None = None) -> None:
        if self.reap_ms and now >= self.reap_at:
            self.reap_at = now + self.reap_ms
            self.reap(now)
        for sid, s in list(self.sessions.items()):
            if s.state == "ended" and now - s.since >= self.ended_keep_ms or now - s.last >= FORGET_MS:
                self._drop(sid, now, "expired")
                continue
            self._info(s, info)
            if s.state == "working" and s.stopped and now - s.act >= self.done_ms and not self._bg_busy(s, info):
                self._to(s, "done", now)
            elif s.state == "working" and not s.stopped and self.idle_ms and now - s.last >= self.idle_ms:
                self._to(s, "idle", now)

    def reap(self, now: int) -> int:
        """End this host's sessions whose Claude Code process is gone (module docstring); how many were ended."""
        live = live_session_ids(self.sessions_dir or claude_sessions_dir(), self.alive)
        if live is None:
            return 0
        n = 0
        for s in list(self.sessions.values()):
            if s.host != self.host or s.state == "ended" or s.id in live or now - s.last < self.reap_ms:
                continue
            self._to(s, "ended", now)
            n += 1
        return n

    def dismiss(self, sid: str, now: int) -> bool:
        """Remove a session from the list (and its messages); a later hook of it lists it again."""
        if sid not in self.sessions:
            return False
        self._drop(sid, now, "dismissed")
        return True

    # ------------------------------------------------------------------ output
    def list(self, match: Callable[[_S], bool] = lambda s: True, finals: bool = True) -> dict:
        return {"version": VERSION, "host": self.host,
                "sessions": [session_shape(s, self.host, finals) for s in reversed(self.sessions.values()) if match(s)]}

    @property
    def captures(self) -> bool:
        """Any message text is kept at all (user prompts and / or assistant replies)."""
        return self.capture_finals or self.capture_prompts

    def session(self, sid: str) -> _S | None:
        return self.sessions.get(sid)

    def message_after(self, mid: str) -> int:
        """Message seq of an id from this server instance ("<epoch>-m<seq>"), else 0 (= from the start)."""
        epoch, _, seq = (mid or "").partition("-m")
        return int(seq) if epoch == self.epoch and seq.isdigit() else 0

    def history(self, sid: str, after: int = 0) -> list[dict]:
        """Stored messages of one session with seq > `after`, oldest first."""
        return [m for m in self.messages.get(sid, ()) if m["seq"] > after]

    def messages_since(self, after: int) -> list[dict]:
        """Stored messages of every session with seq > `after`, in order (a WebSocket resume)."""
        if not after:
            return []
        return sorted((m for q in self.messages.values() for m in q if m["seq"] > after), key=lambda m: m["seq"])

    def message_id(self, m: dict) -> str:
        return f"{self.epoch}-m{m['seq']}"

    def public_message(self, m: dict) -> dict:
        return message_shape(m, self.message_id(m))

    def first_seq(self) -> int:
        """Oldest seq still replayable (a resume from before it misses transitions)."""
        return self.transitions[0]["seq"] if self.transitions else self.seq + 1

    def replay(self, after: int, match: Callable[[dict], bool] = lambda t: True) -> list[dict]:
        return [t for t in self.transitions if t["seq"] > after and match(t)] if after else []

    def resume_after(self, last_event_id: str) -> int:
        epoch, _, seq = (last_event_id or "").partition("-")
        return int(seq) if epoch == self.epoch and seq.isdigit() else 0

    def event_id(self, t: dict) -> str:
        return f"{self.epoch}-{t['seq']}"

    def public(self, t: dict, finals: bool = True) -> dict:
        return transition_shape(t, self.event_id(t), finals)

    def subscribe(self) -> FeedSub:
        sub = FeedSub()
        self.subs.add(sub)
        return sub

    def unsubscribe(self, sub: FeedSub) -> None:
        self.subs.discard(sub)

    # ------------------------------------------------------------------ helpers
    def _info(self, s: _S, info: Callable[[str], tuple] | None) -> None:
        if info is None:
            return
        title, run_id, _ = info(s.id)
        if title:
            s.title = session_title(title)
        if run_id:
            s.run_id = run_id

    def _message(self, s: _S, ev: str, p: dict, now: int) -> None:
        """A user prompt (prompt capture) or a main-agent final reply (final capture) -> one stored message."""
        if ev == "UserPromptSubmit":
            if not self.capture_prompts:
                return
            role, text = "user", message_text(p.get("agentglow_prompt"))  # absent for <task-notification> prompts
        elif ev in ("Stop", "StopFailure", "SubagentStop") and not p.get("agent_id"):
            if not self.capture_finals:
                return
            role, text = "assistant", message_text(p.get("last_assistant_message"))
        else:
            return
        if not text:
            return
        q = self.messages.setdefault(s.id, deque(maxlen=self.max_messages))
        if q and q[-1]["role"] == role == "assistant" and q[-1]["text"] == text:
            return  # the same reply again (a Stop repeated after a background report): one message
        self.mseq += 1
        m = {"type": "message", "seq": self.mseq, "session_id": s.id, "host": s.host or self.host, "role": role, "text": text,
             "at": now, "scope": s.scope, "run_id": s.run_id}
        q.append(m)
        self._publish(m)

    def _drop(self, sid: str, now: int, reason: str) -> None:
        s = self.sessions.pop(sid)
        self.messages.pop(sid, None)
        self.seq += 1
        t = {"type": "removed", "seq": self.seq, "session_id": s.id, "host": s.host or self.host,
             "title": s.title or None, "cwd_name": s.cwd_name or None, "from": s.state or None, "at": now,
             "reason": reason, "scope": s.scope, "run_id": s.run_id}
        self.transitions.append(t)
        self._publish(t)

    def _publish(self, item: dict) -> None:
        for sub in list(self.subs):
            try:
                sub.queue.put_nowait(item)
            except asyncio.QueueFull:
                pass  # slow consumer: drop (it can re-read GET /v1/sessions and .../messages)

    def _final(self, s: _S, p: dict) -> None:
        if self.capture_finals:
            text = final_text(p.get("last_assistant_message"))
            s.last_message = text or s.last_message

    @staticmethod
    def _running(tasks: Any) -> set | None:
        """Ids of Stop's `background_tasks` still in flight (any type: subagent, shell, monitor, ...); None when the
        field is absent (older Claude Code): the adapter's open subagents decide then."""
        if not isinstance(tasks, list):
            return None
        return {str(t.get("id") or i) for i, t in enumerate(tasks)
                if isinstance(t, dict) and str(t.get("status") or "running").lower() not in BG_DONE}

    @staticmethod
    def _bg_busy(s: _S, info: Callable[[str], tuple] | None) -> bool:
        if s.bg is not None:
            return bool(s.bg)
        return bool(info and info(s.id)[2])

    def _to(self, s: _S, state: str, now: int, force: bool = False) -> None:
        if s.state == state and not force:
            return
        old, s.state, s.since = s.state, state, now
        if state != "needs_you":
            s.needs = s.needs_type = None
        if old == state:  # a new needs_you text while already waiting: refreshed, no transition
            return
        self.seq += 1
        t = {"seq": self.seq, "session_id": s.id, "host": s.host or self.host, "title": s.title or None, "cwd_name": s.cwd_name or None,
             "from": old or None, "to": state, "at": now, "scope": s.scope, "run_id": s.run_id,
             "last_message": s.last_message if state in ("done", "failed") else None,
             "needs": s.needs if state == "needs_you" else None}
        self.transitions.append(t)
        self._publish(t)
