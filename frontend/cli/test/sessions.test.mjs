// The Sessions panel reducer (src/scenes/shared/sessions.ts, plain TS without TS-only syntax: Node strips the types):
// snapshot, transitions, resume, sorting and filters.
import { test } from "node:test";
import assert from "node:assert/strict";
import { feedWsUrl, initialSessions, relTime, sessionKey, sessionsReducer, sessionTitle, sortSessions, visibleSessions } from "../../src/scenes/shared/sessions.ts";

const T = 1_800_000_000_000;
const sess = (id, state, since, extra = {}) => ({ session_id: id, host: "mac", title: null, cwd_name: id.toUpperCase(), state, since, last_message: null, needs: null, ...extra });
const snap = (sessions) => ({ type: "sessions", version: 1, host: "mac", sessions });
const tr = (id, sid, from, to, at, extra = {}) => ({ type: "transition", id, session_id: sid, host: "mac", title: null, cwd_name: sid.toUpperCase(), from, to, at, ...extra });
const run = (st, ...msgs) => msgs.reduce((s, [msg, now]) => sessionsReducer(s, { type: "message", msg, now }), st);

test("a snapshot fills the rows without flashing them and goes live", () => {
  const st = run(initialSessions(), [snap([sess("a", "working", T), sess("b", "needs_you", T + 5, { needs: "Claude needs your permission to use Bash" })]), 1]);
  assert.equal(st.status, "live");
  assert.equal(st.host, "mac");
  assert.equal(Object.keys(st.rows).length, 2);
  const b = st.rows[sessionKey("mac", "b")];
  assert.equal(b.needs, "Claude needs your permission to use Bash");
  assert.equal(b.changedAt, 0);
});

test("transitions update a row, create unknown sessions and advance the resume id", () => {
  let st = run(initialSessions(), [snap([sess("a", "working", T)]), 1]);
  st = run(st, [tr("e1-1", "a", "working", "done", T + 10, { last_message: "Fixed it." }), 50]);
  const a = st.rows[sessionKey("mac", "a")];
  assert.equal(a.state, "done");
  assert.equal(a.since, T + 10);
  assert.equal(a.last_message, "Fixed it.");
  assert.equal(a.changedAt, 50);
  assert.equal(st.lastId, "e1-1");
  st = run(st, [tr("e1-2", "c", null, "needs_you", T + 20, { needs: "Pick one" }), 60]);
  assert.equal(st.rows[sessionKey("mac", "c")].needs, "Pick one");
  // leaving needs_you clears the needs text, keeps the last reply
  st = run(st, [tr("e1-3", "a", "done", "working", T + 30), 70]);
  assert.equal(st.rows[sessionKey("mac", "a")].last_message, "Fixed it.");
  st = run(st, [tr("e1-4", "c", "needs_you", "working", T + 40), 80]);
  assert.equal(st.rows[sessionKey("mac", "c")].needs, null);
  assert.equal(st.lastId, "e1-4");
});

test("resume: a replayed transition older than the snapshot only advances the id; resumed marks gaps", () => {
  let st = run(initialSessions(), [snap([sess("a", "working", T)]), 1], [tr("e1-1", "a", null, "working", T), 2]);
  st = sessionsReducer(st, { type: "status", status: "reconnecting" });
  assert.equal(st.status, "reconnecting");
  // reconnect: the new snapshot says done; the replayed transition (older) must not undo it
  st = run(st, [snap([sess("a", "done", T + 100, { last_message: "ok" })]), 200]);
  assert.equal(st.status, "live");
  assert.equal(st.rows[sessionKey("mac", "a")].changedAt, 200); // changed while away: highlighted
  st = run(st, [tr("e1-2", "a", "working", "working", T + 50), 210]);
  assert.equal(st.rows[sessionKey("mac", "a")].state, "done");
  assert.equal(st.lastId, "e1-2");
  st = run(st, [{ type: "resumed", count: 1, complete: false }, 220]);
  assert.equal(st.complete, false);
  // a snapshot drops sessions the server no longer lists
  st = run(st, [snap([]), 230]);
  assert.deepEqual(st.rows, {});
});

test("errors and garbage leave the state alone", () => {
  const st = run(initialSessions(), [snap([sess("a", "idle", T)]), 1]);
  assert.equal(run(st, [{ type: "error", reason: "bad_message" }, 2]), st);
  assert.equal(run(st, [null, 3]), st);
  assert.equal(run(st, [tr("x", "a", null, "bogus", T + 1), 4]), st);
});

test("sorting: needs_you, then working, then most recent; the filter hides ended and idle", () => {
  const rows = [sess("old", "done", T), sess("w1", "working", T + 1), sess("n", "needs_you", T - 50), sess("w2", "working", T + 9), sess("e", "ended", T + 20), sess("i", "idle", T + 30), sess("f", "failed", T + 10)];
  assert.deepEqual(sortSessions(rows).map((s) => s.session_id), ["n", "w2", "w1", "i", "e", "f", "old"]);
  assert.deepEqual(visibleSessions(rows, true).map((s) => s.session_id), ["n", "w2", "w1", "f", "old"]);
});

test("helpers: title fallback, relative time, WebSocket URL", () => {
  assert.equal(sessionTitle({ title: "Barge-in fix", cwd_name: "AI_WATCH", session_id: "x" }), "Barge-in fix");
  assert.equal(sessionTitle({ title: null, cwd_name: "AI_WATCH", session_id: "x" }), "AI_WATCH");
  assert.equal(sessionTitle({ title: null, cwd_name: null, session_id: "abcdef123456" }), "session abcdef12");
  assert.equal(relTime(T, T + 2000), "now");
  assert.equal(relTime(T, T + 42_000), "42s");
  assert.equal(relTime(T, T + 5 * 60_000), "5m");
  assert.equal(relTime(T, T + 3 * 3600_000), "3h");
  assert.equal(relTime(T, T + 2 * 86400_000), "2d");
  assert.equal(feedWsUrl("", { protocol: "https:", host: "x.io" }), "wss://x.io/v1/ws");
  assert.equal(feedWsUrl("http://localhost:8100", { protocol: "https:", host: "x.io" }), "ws://localhost:8100/v1/ws");
  assert.equal(feedWsUrl("https://a.b/glow", { protocol: "http:", host: "x" }), "wss://a.b/glow/v1/ws");
});
