"""Session status feed (sessions.py, GET /v1/sessions + /v1/sessions/stream): states, debounce, background work,
concurrent sessions, SSE replay, and the auth / privacy gates. Driven with the hook payloads in
fixtures/claude_code_hooks.json and explicit timestamps."""
import copy
import json
import socket
import threading
import time
from pathlib import Path

import httpx
import pytest
import uvicorn
from fastapi.testclient import TestClient

from agentglow.auth import make_token
from agentglow.server import create_app
from agentglow.state import Hub

HOOKS = json.loads((Path(__file__).parent / "fixtures" / "claude_code_hooks.json").read_text())
A, B = "aaaa1111-0000-4000-8000-000000000000", "bbbb2222-0000-4000-8000-000000000000"
SUB = "a1b2c3d4e5f60718"
T0 = 1_800_000_000_000
PROMPT_SECRET = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
FINAL_SECRET = "sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"


def hook(name, sid=A, **kw):
    p = copy.deepcopy(HOOKS[name])
    p["session_id"] = sid
    p["transcript_path"] = p["transcript_path"].replace("/S.jsonl", f"/{sid}.jsonl")
    return {**p, **kw}


class Rig:
    def __init__(self, finals=True, done_ms=3000):
        self.hub = Hub(capture_finals=finals, done_ms=done_ms)

    def send(self, t, name, sid=A, scope=None, **kw):
        self.hub.ingest_hook(hook(name, sid, **kw), T0 + t, scope)

    def tick(self, t):
        self.hub.tick(T0 + t)

    def state(self, sid=A):
        return next(s for s in self.hub.feed.list()["sessions"] if s["session_id"] == sid)

    def moves(self, sid=A):
        return [(t["from"], t["to"]) for t in self.hub.feed.transitions if t["session_id"] == sid]

    def turn(self, t, sid=A):
        """A prompt and one Bash call, ending at t + 300 (no Stop)."""
        self.send(t, "UserPromptSubmit", sid)
        self.send(t + 100, "PreToolUse", sid)
        self.send(t + 300, "PostToolUse", sid)


# ------------------------------------------------------------------ states


def test_done_after_quiet_window_with_redacted_short_final():
    r = Rig()
    r.send(0, "SessionStart")
    assert r.state()["state"] == "idle" and r.state()["cwd_name"] == "AI_WATCH"
    r.turn(1000)
    assert r.state()["state"] == "working"
    r.send(2000, "Stop")
    r.tick(4999)
    assert r.state()["state"] == "working"  # still inside the 3 s window
    r.tick(5000)
    s = r.state()
    assert s["state"] == "done" and s["since"] == T0 + 5000 and s["needs"] is None
    assert s["last_message"].startswith("Fixed the barge-in bug. All 12 tests pass.")  # one line, for speech
    assert FINAL_SECRET not in s["last_message"] and "[redacted]" in s["last_message"]
    assert r.moves() == [(None, "idle"), ("idle", "working"), ("working", "done")]
    done = r.hub.feed.transitions[-1]
    assert done["last_message"] == s["last_message"] and done["at"] == T0 + 5000


def test_long_final_is_shortened():
    r = Rig()
    r.turn(0)
    r.send(500, "Stop", last_assistant_message="word " * 400)
    r.tick(5000)
    assert r.state()["state"] == "done" and len(r.state()["last_message"]) <= 500


def test_debounce_stop_then_continue_never_says_done():
    r = Rig()
    r.turn(0)
    r.send(1000, "Stop", stop_hook_active=False)
    r.send(1500, "UserPromptSubmit", prompt="<task-notification><summary>Agent done</summary></task-notification>")
    r.tick(5000)
    assert r.state()["state"] == "working"
    r.send(6000, "Stop")
    r.send(7000, "PreToolUse")  # a late tool call after Stop restarts the quiet window
    r.tick(9500)
    assert r.state()["state"] == "working"
    r.tick(10_000)
    assert r.state()["state"] == "done"
    assert r.moves() == [(None, "working"), ("working", "done")]  # exactly one "done"


def test_done_window_is_configurable(monkeypatch):
    monkeypatch.setenv("AGENTGLOW_DONE_AFTER_S", "0.5")
    r = Rig(done_ms=None)
    r.turn(0)
    r.send(1000, "Stop")
    r.tick(1500)
    assert r.state()["state"] == "done"


def test_needs_you_on_permission_prompt_then_back_to_work():
    r = Rig()
    r.send(0, "UserPromptSubmit")
    r.send(100, "PreToolUse")
    r.send(6100, "Notification_permission")
    s = r.state()
    assert s["state"] == "needs_you" and s["needs"] == "Claude needs your permission to use Bash"
    t = r.hub.feed.transitions[-1]
    assert (t["from"], t["to"], t["needs"]) == ("working", "needs_you", "Claude needs your permission to use Bash")
    # the 3D scene shows the main agent waiting on the user, and thinking again once answered
    waits = [e for e in r.hub.buffer if e["type"] == "agent" and e.get("status") == "waiting"]
    assert waits and waits[-1]["reason"] == "needs you"
    r.send(9000, "PostToolUse")
    assert r.state()["state"] == "working" and r.state()["needs"] is None
    after = [e for e in r.hub.buffer if e["type"] == "agent" and e["id"] == waits[-1]["id"]]
    assert after[-1]["status"] != "waiting"
    r.send(9500, "Stop")
    r.tick(12_500)
    assert r.state()["state"] == "done"
    assert r.moves() == [(None, "working"), ("working", "needs_you"), ("needs_you", "working"), ("working", "done")]


def test_idle_and_other_notifications():
    r = Rig()
    r.turn(0)  # Esc: no Stop fires
    r.send(61_000, "Notification_auth")
    assert r.state()["state"] == "working"
    r.send(62_000, "Notification_idle")
    assert r.state()["state"] == "idle"
    r.turn(70_000)
    r.send(71_000, "Stop")
    r.tick(74_000)
    r.send(131_000, "Notification_idle")  # Claude Code's 60 s reminder after a finished turn: still done
    assert r.state()["state"] == "done"


def test_failed_on_stop_failure_at_once():
    r = Rig()
    r.turn(0)
    r.send(1000, "StopFailure")
    s = r.state()
    assert s["state"] == "failed" and s["since"] == T0 + 1000 and s["last_message"] == "API Error: Rate limit reached"
    r.tick(10_000)
    assert r.state()["state"] == "failed"
    r.turn(20_000)  # the user retries
    assert r.state()["state"] == "working"


def test_background_subagent_keeps_session_working_until_it_stops():
    r = Rig()
    r.send(0, "UserPromptSubmit")
    r.send(100, "PreToolUse", tool_name="Agent", tool_use_id="toolu_AG",
           tool_input={"subagent_type": "Explore", "description": "look", "run_in_background": True})
    r.send(150, "SubagentStart")
    r.send(200, "PostToolUse", tool_name="Agent", tool_use_id="toolu_AG", tool_response={"status": "async_launched"})
    r.send(300, "Stop_background")
    r.tick(20_000)
    assert r.state()["state"] == "working"  # its background agent is still running
    r.send(25_000, "SubagentStop")
    r.tick(25_500)
    assert r.state()["state"] == "working"  # its report wakes the main agent next: wait out the window
    r.tick(28_000)
    assert r.state()["state"] == "done"


def test_background_without_list_uses_open_subagents():
    r = Rig()
    r.send(0, "UserPromptSubmit")
    r.send(100, "PreToolUse", tool_name="Agent", tool_use_id="toolu_AG",
           tool_input={"subagent_type": "Explore", "description": "look", "run_in_background": True})
    r.send(150, "SubagentStart")
    stop = hook("Stop")
    del stop["background_tasks"]  # older Claude Code: no list
    r.hub.ingest_hook(stop, T0 + 300)
    r.tick(10_000)
    assert r.state()["state"] == "working"
    r.send(15_000, "SubagentStop")
    r.tick(18_000)
    assert r.state()["state"] == "done"


def test_finished_shell_in_background_tasks_does_not_block():
    r = Rig()
    r.turn(0)
    r.send(500, "Stop", background_tasks=[{"id": "b1", "type": "shell", "status": "completed", "command": "make"}])
    r.tick(3500)
    assert r.state()["state"] == "done"


def test_concurrent_sessions_are_independent_and_most_recent_first():
    r = Rig()
    r.turn(0, A)
    r.turn(100, B)
    r.send(1000, "Stop", A)
    r.send(1200, "Notification_permission", B)
    r.tick(4000)
    out = r.hub.feed.list()
    assert out["version"] == 1
    by = {s["session_id"]: s for s in out["sessions"]}
    assert by[A]["state"] == "done" and by[B]["state"] == "needs_you"
    assert by[A]["needs"] is None and by[B]["last_message"] is None
    assert [s["session_id"] for s in out["sessions"]] == [B, A]
    assert set(out["sessions"][0]) == {"session_id", "host", "title", "cwd_name", "state", "since", "last_message",
                                       "needs"}
    r.send(5000, "SessionEnd", A)
    assert r.state(A)["state"] == "ended" and r.state(B)["state"] == "needs_you"
    r.tick(5000 + 10 * 60_000)
    assert [s["session_id"] for s in r.hub.feed.list()["sessions"]] == [B]  # ended ones leave the list


def test_title_from_transcript(tmp_path):
    r = Rig()
    tr = tmp_path / f"{A}.jsonl"
    tr.write_text(json.dumps({"type": "custom-title", "customTitle": "AI Watch", "sessionId": A}) + "\n")
    r.send(0, "UserPromptSubmit", transcript_path=str(tr))
    assert r.state()["title"] == "AI Watch"
    r.send(1000, "Stop", transcript_path=str(tr))
    r.tick(4000)
    assert r.hub.feed.transitions[-1]["title"] == "AI Watch"


def test_existing_scene_events_unchanged_without_notification():
    """The feed only reads payloads: the world events of a session without notifications are as before."""
    def run(hub):
        for t, name in enumerate(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"]):
            hub.ingest_hook(hook(name), T0 + t * 100)
        return [(e["type"], e.get("status")) for e in hub.buffer]
    assert run(Hub()) == run(Hub(capture_finals=True))


# ------------------------------------------------------------------ privacy and auth


def test_finals_off_by_default_and_prompts_never_kept():
    r = Rig(finals=False)
    r.turn(0)
    r.send(1000, "Stop")
    r.tick(4000)
    s = r.state()
    assert s["state"] == "done" and s["last_message"] is None
    assert r.hub.feed.transitions[-1]["last_message"] is None
    for finals in (False, True):
        r = Rig(finals=finals)
        r.turn(0)
        r.send(1000, "Stop")
        r.tick(4000)
        blob = json.dumps([r.hub.feed.list(), list(r.hub.feed.transitions)])
        assert "barge-in bug, my key" not in blob and PROMPT_SECRET not in blob and FINAL_SECRET not in blob


def drive(c, sid=A, scope=None, headers=None):
    q = f"?scope={scope}" if scope else ""
    for name in ("UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"):
        assert c.post(f"/v1/claude-code{q}", json=hook(name, sid), headers=headers or {}).status_code == 200
    c.app.state.hub.tick(int(time.time() * 1000) + 60_000)


def test_http_finals_need_capture():
    c = TestClient(create_app())
    drive(c)
    s = c.get("/v1/sessions").json()["sessions"][0]
    assert s["state"] == "done" and s["last_message"] is None
    assert c.get("/live/health").json()["finals"] is False
    c = TestClient(create_app(capture_finals=True))
    drive(c)
    assert c.get("/v1/sessions").json()["sessions"][0]["last_message"].startswith("Fixed the barge-in bug.")
    assert c.get("/live/health").json()["finals"] is True
    assert create_app(capture_prompts=True).state.hub.feed.capture_finals  # prompt capture implies it


def test_http_finals_with_ingest_key_only_for_key_holders():
    key = "feed-test-key"
    c = TestClient(create_app(capture_finals=True, ingest_key=key))
    drive(c, headers={"x-api-key": key})
    assert c.get("/v1/sessions").json()["sessions"][0]["last_message"] is None  # no key: state only
    assert c.get("/v1/sessions", headers={"x-api-key": "nope"}).json()["sessions"][0]["last_message"] is None
    s = c.get("/v1/sessions", headers={"x-api-key": key}).json()["sessions"][0]
    assert s["state"] == "done" and s["last_message"].startswith("Fixed the barge-in bug.")
    assert c.get("/v1/sessions", headers={"Authorization": f"Bearer {key}"}).json()["sessions"][0]["last_message"]


def test_http_secret_mode_needs_token_and_scopes_sessions():
    secret = "feed-secret"
    c = TestClient(create_app(secret=secret, capture_finals=True))
    drive(c, A, scope="alice")
    drive(c, B, scope="bob")
    assert c.get("/v1/sessions").status_code == 401
    assert c.get("/v1/sessions/stream").status_code == 401
    alice = c.get("/v1/sessions", headers={"Authorization": f"Bearer {make_token(secret, scope='alice')}"}).json()
    assert [s["session_id"] for s in alice["sessions"]] == [A]
    admin = c.get("/v1/sessions", headers={"Authorization": f"Bearer {make_token(secret)}"}).json()
    assert {s["session_id"] for s in admin["sessions"]} == {A, B}


def test_cli_capture_finals_gate(capsys):
    from agentglow.cli import capture_finals

    on = {"AGENTGLOW_CAPTURE_FINALS": "1"}
    assert capture_finals("127.0.0.1", None, on) and capture_finals("::1", None, on)
    assert not capture_finals("127.0.0.1", None, {})
    assert not capture_finals("0.0.0.0", None, on)  # shared bind without a key: ignored, with a warning
    assert "AGENTGLOW_CAPTURE_FINALS ignored" in capsys.readouterr().err
    assert capture_finals("0.0.0.0", "k", on)  # key holders only (server side)
    assert capture_finals("127.0.0.1", None, {"AGENTGLOW_CAPTURE_PROMPTS": "1"})  # prompt capture implies it


# ------------------------------------------------------------------ SSE replay


@pytest.fixture
def server():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    hub = Hub(capture_finals=True)
    srv = uvicorn.Server(uvicorn.Config(create_app(hub=hub), port=port, log_level="error"))
    threading.Thread(target=srv.run, daemon=True).start()
    for _ in range(100):
        if srv.started:
            break
        time.sleep(0.05)
    yield f"http://127.0.0.1:{port}", hub
    srv.should_exit = True


def read_until(url, headers, n):
    """(ids, data) of the first n SSE messages."""
    ids, data = [], []
    with httpx.stream("GET", url, headers=headers, timeout=5) as r:
        assert r.headers["content-type"].startswith("text/event-stream")
        for ln in r.iter_lines():
            if ln.startswith("id: "):
                ids.append(ln[4:])
            elif ln.startswith("data: "):
                data.append(json.loads(ln[6:]))
                if len(data) == n:
                    break
    return ids, data


def test_sse_stream_replays_missed_transitions(server):
    base, hub = server
    feed = hub.feed
    url = f"{base}/v1/sessions/stream"
    # a consumer saw A start working, then lost its connection; meanwhile A finished and B asked for permission
    r = Rig()
    r.hub = hub
    r.turn(0, A)
    seen = feed.event_id(feed.transitions[-1])
    r.send(1000, "Stop", A)
    r.tick(4000)
    r.send(4100, "UserPromptSubmit", B)
    r.send(4200, "Notification_permission", B)
    ids, data = read_until(url, {"last-event-id": seen}, 3)
    assert [(d["session_id"], d["from"], d["to"]) for d in data] == [
        (A, "working", "done"), (B, None, "working"), (B, "working", "needs_you")]
    assert data[0]["last_message"].startswith("Fixed the barge-in bug.") and "needs" not in data[0]
    assert data[2]["needs"] == "Claude needs your permission to use Bash" and "last_message" not in data[2]
    assert set(data[0]) == {"id", "session_id", "host", "title", "cwd_name", "from", "to", "at", "last_message"}
    assert [d["id"] for d in data] == ids
    assert all(i.startswith(feed.epoch + "-") for i in ids)
    # resuming from the last one: nothing replayed, only the next live transition (posted on the server's loop)
    threading.Timer(0.3, lambda: httpx.post(f"{base}/v1/claude-code", json=hook("PostToolUse", B))).start()
    ids2, data2 = read_until(url, {"last-event-id": ids[-1]}, 1)
    assert [(d["session_id"], d["from"], d["to"]) for d in data2] == [(B, "needs_you", "working")]
    assert int(ids2[0].rpartition("-")[2]) == int(ids[-1].rpartition("-")[2]) + 1
    # a fresh consumer, or one from before a restart (another epoch), gets no history: it reads GET /v1/sessions
    assert feed.replay(feed.resume_after(""), lambda t: True) == []
    assert feed.replay(feed.resume_after(f"old-{ids[0].rpartition('-')[2]}"), lambda t: True) == []
    states = {s["session_id"]: s["state"] for s in httpx.get(f"{base}/v1/sessions").json()["sessions"]}
    assert states == {A: "done", B: "working"}


# ------------------------------------------------------------------ WebSocket (/v1/ws)


def test_host_field_from_env(monkeypatch):
    monkeypatch.setenv("AGENTGLOW_HOSTNAME", "studio-mac")
    r = Rig()
    r.turn(0)
    assert r.state()["host"] == "studio-mac" and r.hub.feed.transitions[-1]["host"] == "studio-mac"
    monkeypatch.delenv("AGENTGLOW_HOSTNAME")
    assert Rig().hub.feed.host  # the OS hostname otherwise


def test_ws_snapshot_resume_send_and_live_transitions():
    hub = Hub(capture_finals=True)
    c = TestClient(create_app(hub=hub))
    r = Rig()
    r.hub = hub
    r.turn(0, A)
    seen = hub.feed.event_id(hub.feed.transitions[-1])  # the consumer's last id before it dropped
    r.send(1000, "Stop", A)
    r.tick(4000)
    r.send(4100, "UserPromptSubmit", B)
    r.send(4200, "Notification_permission", B)
    with c.websocket_connect("/v1/ws") as ws:
        snap = ws.receive_json()
        assert snap["type"] == "sessions" and snap["version"] == 1 and snap["host"] == hub.feed.host
        states = {s["session_id"]: (s["state"], s["needs"]) for s in snap["sessions"]}
        assert states == {A: ("done", None), B: ("needs_you", "Claude needs your permission to use Bash")}
        assert next(s for s in snap["sessions"] if s["session_id"] == A)["last_message"].startswith("Fixed")
        ws.send_json({"type": "resume", "after": seen})
        got = [ws.receive_json() for _ in range(4)]
        assert [(m["type"], m.get("session_id"), m.get("to")) for m in got] == [
            ("transition", A, "done"), ("transition", B, "working"), ("transition", B, "needs_you"),
            ("resumed", None, None)]
        assert got[0]["last_message"].startswith("Fixed") and got[2]["needs"].startswith("Claude needs")
        assert got[3] == {"type": "resumed", "count": 3, "complete": True}
        ws.send_json({"type": "resume", "after": seen})  # nothing is sent twice on one connection
        assert ws.receive_json() == {"type": "resumed", "count": 0, "complete": True}
        ws.send_json({"type": "resume", "after": "old-1"})  # another server instance: rely on the snapshot
        assert ws.receive_json() == {"type": "resumed", "count": 0, "complete": False}
        ws.send_json({"type": "send", "session_id": A, "text": "run the tests again"})
        assert ws.receive_json() == {"type": "error", "reason": "not_supported_yet", "request": "send"}
        ws.send_text("not json")
        assert ws.receive_json() == {"type": "error", "reason": "bad_message"}
        c.post("/v1/claude-code", json=hook("PostToolUse", B))  # the user answered: a live transition
        live = ws.receive_json()
        assert (live["type"], live["session_id"], live["from"], live["to"]) == ("transition", B, "needs_you", "working")
        assert int(live["id"].rpartition("-")[2]) == hub.feed.seq


def test_ws_auth_and_privacy_gates():
    from starlette.websockets import WebSocketDisconnect

    key, secret = "feed-test-key", "feed-secret"
    c = TestClient(create_app(capture_finals=True, ingest_key=key))
    drive(c, headers={"x-api-key": key})
    with c.websocket_connect("/v1/ws") as ws:  # no key: states only
        assert ws.receive_json()["sessions"][0]["last_message"] is None
    with c.websocket_connect("/v1/ws", headers={"x-api-key": key}) as ws:
        assert ws.receive_json()["sessions"][0]["last_message"].startswith("Fixed")
    c = TestClient(create_app(secret=secret))
    drive(c, A, scope="alice")
    drive(c, B, scope="bob")
    with pytest.raises(WebSocketDisconnect) as e:
        with c.websocket_connect("/v1/ws") as ws:
            ws.receive_json()
    assert e.value.code == 1008
    tok = make_token(secret, scope="alice")
    with c.websocket_connect("/v1/ws", headers={"Authorization": f"Bearer {tok}"}) as ws:
        snap = ws.receive_json()
        assert [s["session_id"] for s in snap["sessions"]] == [A] and snap["sessions"][0]["last_message"] is None


# ------------------------------------------------------------------ message history (chat threads)


def chat(r, t, sid=A, prompt="fix the barge-in bug, my key is " + PROMPT_SECRET, reply=None):
    r.send(t, "UserPromptSubmit", sid, prompt=prompt)
    r.send(t + 100, "PreToolUse", sid)
    r.send(t + 300, "PostToolUse", sid)
    r.send(t + 500, "Stop", sid, **({"last_assistant_message": reply} if reply is not None else {}))


def test_messages_capture_full_text_redacted_in_order():
    r = Rig()
    r.hub = Hub(capture_prompts=True, done_ms=3000)
    chat(r, 0)
    chat(r, 10_000, prompt="now run the tests\n\n```sh\nmake test\n```", reply="Done.\n\n- 12 passed\n- 0 failed")
    msgs = [r.hub.feed.public_message(m) for m in r.hub.feed.history(A)]
    assert [(m["role"], m["at"]) for m in msgs] == [("user", T0), ("assistant", T0 + 500), ("user", T0 + 10_000),
                                                   ("assistant", T0 + 10_500)]
    assert msgs[0]["text"].startswith("fix the barge-in bug") and PROMPT_SECRET not in msgs[0]["text"]
    assert "[redacted]" in msgs[0]["text"]
    assert msgs[1]["text"].startswith("Fixed the barge-in bug.\n\nAll 12 tests pass.")  # line breaks kept
    assert FINAL_SECRET not in msgs[1]["text"]
    assert msgs[2]["text"] == "now run the tests\n\n```sh\nmake test\n```"
    assert set(msgs[0]) == {"id", "session_id", "host", "role", "text", "at"}
    assert msgs[0]["id"] == f"{r.hub.feed.epoch}-m1" and msgs[0]["host"] == r.hub.feed.host


def test_messages_skip_notifications_subagents_and_repeated_replies():
    r = Rig()
    r.hub = Hub(capture_prompts=True, done_ms=3000)
    chat(r, 0)
    r.send(1000, "UserPromptSubmit", prompt="<task-notification><summary>Agent done</summary></task-notification>")
    r.send(1100, "SubagentStop")  # a subagent's reply is not the conversation
    r.send(1200, "Stop")  # the same final again
    r.send(1300, "Stop", last_assistant_message="  ")
    assert [m["role"] for m in r.hub.feed.history(A)] == ["user", "assistant"]
    r.send(1400, "SubagentStop", agent_id=None, last_assistant_message="Main agent reply")
    assert r.hub.feed.history(A)[-1]["text"] == "Main agent reply"


def test_messages_cap_per_message_and_per_session():
    from agentglow.scrub import MESSAGE_MAX

    r = Rig()
    r.hub = Hub(capture_prompts=True, done_ms=3000)
    r.hub.feed.max_messages = 5
    long = "x" * 2000 + "\n" + "word " * 10_000
    r.send(0, "UserPromptSubmit", prompt=long)
    m = r.hub.feed.history(A)[0]
    assert len(m["text"]) == MESSAGE_MAX and "\n" in m["text"] and m["text"].endswith("…")
    for i in range(6):
        chat(r, 1000 * (i + 1), prompt=f"p{i}", reply=f"r{i}")
    assert [m["text"] for m in r.hub.feed.history(A)] == ["r3", "p4", "r4", "p5", "r5"]
    r.send(100_000, "SessionEnd")
    r.tick(100_000 + 10 * 60_000)
    assert r.hub.feed.history(A) == [] and A not in r.hub.feed.messages  # dropped with the session


def test_message_gates():
    # nothing: no messages; finals only: replies but never prompts; prompt capture: both
    for kw, roles in (({}, []), ({"capture_finals": True}, ["assistant"]),
                      ({"capture_prompts": True}, ["user", "assistant"])):
        r = Rig()
        r.hub = Hub(done_ms=3000, **kw)
        chat(r, 0)
        assert [m["role"] for m in r.hub.feed.history(A)] == roles, kw
        blob = json.dumps([list(q) for q in r.hub.feed.messages.values()])
        assert ("barge-in bug, my key" in blob) == bool(kw.get("capture_prompts"))
        assert PROMPT_SECRET not in blob and FINAL_SECRET not in blob


def test_http_messages_api_after_and_gates():
    c = TestClient(create_app(capture_prompts=True))
    for name in ("UserPromptSubmit", "Stop"):
        c.post("/v1/claude-code", json=hook(name))
    out = c.get(f"/v1/sessions/{A}/messages").json()
    assert out["version"] == 1 and out["session_id"] == A and out["hidden"] is False
    assert out["capture"] == {"prompts": True, "finals": True}
    assert [m["role"] for m in out["messages"]] == ["user", "assistant"]
    after = c.get(f"/v1/sessions/{A}/messages", params={"after": out["messages"][0]["id"]}).json()["messages"]
    assert [m["role"] for m in after] == ["assistant"]
    assert len(c.get(f"/v1/sessions/{A}/messages", params={"after": "old-m1"}).json()["messages"]) == 2
    assert c.get(f"/v1/sessions/{B}/messages").status_code == 404
    assert c.get("/live/health").json()["prompts"] is True
    # capture off: the session is there, no messages
    c = TestClient(create_app())
    drive(c)
    out = c.get(f"/v1/sessions/{A}/messages").json()
    assert out["messages"] == [] and out["capture"] == {"prompts": False, "finals": False} and out["hidden"] is False
    # with an ingest key: only callers sending it
    key = "feed-test-key"
    c = TestClient(create_app(capture_finals=True, ingest_key=key))
    drive(c, headers={"x-api-key": key})
    out = c.get(f"/v1/sessions/{A}/messages").json()
    assert out["messages"] == [] and out["hidden"] is True
    out = c.get(f"/v1/sessions/{A}/messages", headers={"x-api-key": key}).json()
    assert [m["role"] for m in out["messages"]] == ["assistant"] and out["hidden"] is False
    # secret mode: scoped like the session list
    secret = "feed-secret"
    c = TestClient(create_app(secret=secret, capture_finals=True))
    drive(c, A, scope="alice")
    drive(c, B, scope="bob")
    assert c.get(f"/v1/sessions/{A}/messages").status_code == 401
    alice = {"Authorization": f"Bearer {make_token(secret, scope='alice')}"}
    assert c.get(f"/v1/sessions/{A}/messages", headers=alice).json()["messages"]
    assert c.get(f"/v1/sessions/{B}/messages", headers=alice).status_code == 404


def test_ws_message_frames_live_and_resume():
    hub = Hub(capture_prompts=True, done_ms=3000)
    c = TestClient(create_app(hub=hub))
    r = Rig()
    r.hub = hub
    r.send(0, "UserPromptSubmit", prompt="first")
    seen_t = hub.feed.event_id(hub.feed.transitions[-1])
    seen_m = hub.feed.message_id(hub.feed.history(A)[-1])
    r.send(500, "Stop", last_assistant_message="reply one")  # missed while away
    with c.websocket_connect("/v1/ws") as ws:
        assert ws.receive_json()["type"] == "sessions"
        ws.send_json({"type": "resume", "after": seen_t, "messages_after": seen_m})
        got = ws.receive_json()
        assert (got["type"], got["role"], got["text"]) == ("message", "assistant", "reply one")
        assert set(got) == {"type", "id", "session_id", "host", "role", "text", "at"}
        assert ws.receive_json()["type"] == "resumed"
        c.post("/v1/claude-code", json=hook("UserPromptSubmit", prompt="second **bold**"))  # still working: no transition
        live = ws.receive_json()
        assert (live["type"], live["role"], live["text"], live["session_id"]) == ("message", "user", "second **bold**", A)
        assert live["id"] == hub.feed.message_id(hub.feed.history(A)[-1])


def test_ws_and_sse_message_frames_need_the_key():
    key = "feed-test-key"
    c = TestClient(create_app(capture_finals=True, ingest_key=key))
    with c.websocket_connect("/v1/ws") as anon, c.websocket_connect("/v1/ws", headers={"x-api-key": key}) as ws:
        anon.receive_json()
        ws.receive_json()
        c.post("/v1/claude-code", json=hook("UserPromptSubmit"), headers={"x-api-key": key})
        c.post("/v1/claude-code", json=hook("Stop"), headers={"x-api-key": key})
        c.post("/v1/claude-code", json=hook("SessionEnd"), headers={"x-api-key": key})
        anon_types = [anon.receive_json()["type"] for _ in range(2)]  # working, ended: no message in between
        assert anon_types == ["transition", "transition"]
        types = [ws.receive_json()["type"] for _ in range(3)]
        assert types == ["transition", "message", "transition"]


def test_sse_stream_carries_message_frames_without_ids(server):
    base, hub = server
    threading.Timer(0.3, lambda: httpx.post(f"{base}/v1/claude-code", json=hook("Stop", B, last_assistant_message="hi"))).start()
    ids, data = read_until(f"{base}/v1/sessions/stream", {}, 2)
    msg = next(d for d in data if d.get("type") == "message")
    assert (msg["role"], msg["text"], msg["session_id"]) == ("assistant", "hi", B)
    assert len(ids) == 1  # only the transition carries an SSE id
