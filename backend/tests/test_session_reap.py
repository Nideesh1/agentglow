"""Session feed cleanup (sessions.py): liveness reaping from Claude Code's `~/.claude/sessions/<pid>.json` files (a
fake sessions dir and a fake pid check), the ended grace period, host scoping, and DELETE /v1/sessions/{id} with its
`removed` frame."""
import json

from fastapi.testclient import TestClient

from agentglow.cli import session_reap_s
from agentglow.server import create_app
from agentglow.sessions import _S, SessionFeed, live_session_ids
from agentglow.state import Hub
from test_session_feed import A, B, T0, hook

REAP = 30_000
KEEP = 10 * 60_000


def write(d, pid, sid, **extra):
    (d / f"{pid}.json").write_text(json.dumps({"pid": pid, "sessionId": sid, **extra}))


class Box:
    """A fake machine: a sessions dir and the set of live pids."""

    def __init__(self, tmp_path):
        self.dir = tmp_path / "sessions"
        self.dir.mkdir()
        self.pids: set[int] = set()
        self.hub = Hub(capture_finals=True, capture_prompts=True, done_ms=3000, session_reap_ms=REAP)
        f = self.hub.feed
        f.sessions_dir, f.alive, f.ended_keep_ms = self.dir, self.pids.__contains__, KEEP

    def run(self, pid, sid):
        write(self.dir, pid, sid)
        self.pids.add(pid)

    def send(self, t, name, sid=A, **kw):
        self.hub.ingest_hook(hook(name, sid, **kw), T0 + t)

    def tick(self, t):
        self.hub.tick(T0 + t)

    def states(self):
        return {s["session_id"]: s["state"] for s in self.hub.feed.list()["sessions"]}


def test_live_session_ids_reads_json_only_and_checks_pids(tmp_path):
    d = tmp_path / "sessions"
    assert live_session_ids(d) is None  # no sessions dir: not a Claude Code machine
    d.mkdir()
    write(d, 11, A)
    write(d, 12, B)
    write(d, 13, "other-os", pidDomain="some-vm")  # another pid namespace: cannot check, counted alive
    (d / "11.abcdef.key").write_text("not json, never read")
    (d / "junk.json").write_text(json.dumps(["no", "session"]))
    assert live_session_ids(d, {11}.__contains__) == {A, "other-os"}
    (d / "14.json").write_text("{half a fi")  # being written: skip the round
    assert live_session_ids(d, lambda pid: True) is None


def test_dead_process_ends_the_session_then_it_is_removed_after_the_grace(tmp_path):
    b = Box(tmp_path)
    b.run(100, A)
    b.run(200, B)
    for sid in (A, B):
        b.send(0, "UserPromptSubmit", sid, prompt="hello")
        b.send(100, "Stop", sid)
    b.tick(5000)
    assert b.states() == {A: "done", B: "done"}
    b.pids.discard(200)  # B's terminal was closed without a SessionEnd
    b.tick(20_000)  # reap rounds every 30 s from the first tick: the next one is at 35 s
    assert b.states()[B] == "done"
    b.tick(35_000)
    assert b.states() == {A: "done", B: "ended"}
    moves = [(t["from"], t["to"]) for t in b.hub.feed.transitions if t["session_id"] == B]
    assert moves[-1] == ("done", "ended")
    assert b.hub.feed.history(B)  # still readable during the grace
    b.tick(35_000 + KEEP - 1)
    assert B in b.states()
    b.tick(35_000 + KEEP)
    assert b.states() == {A: "done"} and b.hub.feed.history(B) == [] and B not in b.hub.feed.messages
    gone = b.hub.feed.transitions[-1]
    assert (gone["type"], gone["session_id"], gone["from"], gone["reason"]) == ("removed", B, "ended", "expired")
    b.send(KEEP * 2, "UserPromptSubmit", B, prompt="back again")  # a resumed session is listed again
    assert b.states()[B] == "working"


def test_a_session_with_a_recent_hook_or_a_live_file_is_kept(tmp_path):
    b = Box(tmp_path)
    b.send(0, "UserPromptSubmit")  # no file yet (Claude Code just started): not reaped while hooks are fresh
    b.tick(29_000)
    b.send(29_500, "PreToolUse")
    b.tick(30_000)
    assert b.states() == {A: "working"}
    b.run(300, A)
    b.tick(700_000)
    assert b.states() == {A: "idle"}  # the idle rule still applies; the process is alive


def test_no_sessions_dir_or_reaping_off_does_nothing(tmp_path):
    b = Box(tmp_path)
    b.hub.feed.sessions_dir = tmp_path / "missing"
    b.send(0, "UserPromptSubmit")
    b.send(100, "Stop")
    b.tick(120_000)
    assert b.states() == {A: "done"}
    off = Hub(done_ms=3000)  # the default (create_app without session_reap_s, tests, embedders)
    assert off.feed.reap_ms == 0
    off.feed.sessions_dir, off.feed.alive = b.dir, lambda pid: False
    off.ingest_hook(hook("UserPromptSubmit"), T0)
    off.tick(T0 + 3_600_000)
    assert off.feed.list()["sessions"][0]["state"] == "idle"


def test_only_this_hosts_sessions_are_reaped(tmp_path):
    b = Box(tmp_path)
    b.send(0, "UserPromptSubmit")
    f = b.hub.feed
    f.sessions["far"] = _S("far", "working", T0, T0, T0, host="other-machine")  # pooled from another machine
    b.tick(60_000)
    assert b.states() == {A: "ended", "far": "working"}
    assert next(s for s in f.list()["sessions"] if s["session_id"] == "far")["host"] == "other-machine"


def test_ended_keep_from_env_and_reap_interval_from_cli(monkeypatch):
    monkeypatch.setenv("AGENTGLOW_ENDED_KEEP_MIN", "2")
    assert SessionFeed().ended_keep_ms == 120_000
    monkeypatch.delenv("AGENTGLOW_ENDED_KEEP_MIN")
    assert SessionFeed().ended_keep_ms == KEEP
    assert session_reap_s(None, {}) == 30 and session_reap_s(None, {"AGENTGLOW_SESSION_REAP_S": "5"}) == 5
    assert session_reap_s(0, {"AGENTGLOW_SESSION_REAP_S": "5"}) == 0 and session_reap_s(None, {"AGENTGLOW_SESSION_REAP_S": "x"}) == 30
    assert create_app(session_reap_s=15).state.hub.feed.reap_ms == 15_000


def test_dismiss_removes_the_session_and_tells_every_viewer():
    hub = Hub(capture_finals=True, capture_prompts=True, done_ms=3000)
    c = TestClient(create_app(hub=hub))
    for sid in (A, B):
        hub.ingest_hook(hook("UserPromptSubmit", sid, prompt="hi"), T0)
        hub.ingest_hook(hook("Stop", sid), T0 + 100)
    hub.tick(T0 + 5000)
    with c.websocket_connect("/v1/ws") as ws:
        assert ws.receive_json()["type"] == "sessions"
        assert c.delete("/v1/sessions/nope").status_code == 404
        r = c.delete(f"/v1/sessions/{B}")
        assert r.status_code == 200 and r.json() == {"version": 1, "session_id": B, "host": hub.feed.host, "removed": True}
        frame = ws.receive_json()
        assert frame["type"] == "removed" and frame["session_id"] == B and frame["from"] == "done"
        assert frame["reason"] == "dismissed" and frame["host"] == hub.feed.host and frame["id"] == hub.feed.event_id(hub.feed.transitions[-1])
        assert set(frame) == {"type", "id", "session_id", "host", "title", "cwd_name", "from", "at", "reason"}
    assert [s["session_id"] for s in c.get("/v1/sessions").json()["sessions"]] == [A]
    assert c.get(f"/v1/sessions/{B}/messages").status_code == 404 and B not in hub.feed.messages
    assert c.delete(f"/v1/sessions/{B}").status_code == 404  # already gone
    with c.websocket_connect("/v1/ws") as ws:  # a reconnecting viewer replays the removal
        ws.receive_json()
        ws.send_json({"type": "resume", "after": f"{hub.feed.epoch}-1"})
        got = []
        while (m := ws.receive_json())["type"] != "resumed":
            got.append(m)
        assert got[-1]["type"] == "removed" and got[-1]["session_id"] == B
    hub.ingest_hook(hook("UserPromptSubmit", B, prompt="again"), T0 + 9000)  # active again: listed again
    assert {s["session_id"] for s in c.get("/v1/sessions").json()["sessions"]} == {A, B}


def test_dismiss_uses_the_viewer_auth():
    from agentglow.auth import make_token

    secret = "feed-secret"
    c = TestClient(create_app(secret=secret))
    c.post("/v1/claude-code?scope=alice", json=hook("UserPromptSubmit", A))
    c.post("/v1/claude-code?scope=bob", json=hook("UserPromptSubmit", B))
    assert c.delete(f"/v1/sessions/{A}").status_code == 401
    bob = {"Authorization": f"Bearer {make_token(secret, scope='bob')}"}
    assert c.delete(f"/v1/sessions/{A}", headers=bob).status_code == 404  # outside bob's scope
    assert c.delete(f"/v1/sessions/{B}", headers=bob).status_code == 200
    assert [s["session_id"] for s in c.app.state.hub.feed.list()["sessions"]] == [A]


def test_sse_carries_the_removed_frame_with_an_id():
    hub = Hub(done_ms=3000)
    hub.ingest_hook(hook("UserPromptSubmit", A), T0)
    sub = hub.feed.subscribe()
    hub.feed.dismiss(A, T0 + 10)
    t = sub.queue.get_nowait()
    pub = hub.feed.public(t)
    assert pub["type"] == "removed" and pub["id"] == hub.feed.event_id(t) and pub["reason"] == "dismissed"
