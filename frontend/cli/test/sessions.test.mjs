// The Sessions panel reducer (src/scenes/shared/sessions.ts, plain TS without TS-only syntax: Node strips the types):
// snapshot, transitions, resume, sorting and filters, chat threads; and the markdown subset of the thread view.
import { test } from "node:test";
import assert from "node:assert/strict";
import { duplicateTitles, feedWsUrl, initialSessions, mergeMessages, messageSeq, relTime, sessionKey, sessionsReducer, sessionTitle, shortId, sortSessions, threadOf, THREAD_MAX, visibleSessions } from "../../src/scenes/shared/sessions.ts";
import { parseInline, parseMarkdown, safeHref } from "../../src/scenes/shared/markdown.ts";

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

// ---- chat threads (the /sessions page): message frames, history answers, reconnects
const msg = (seq, sid, role, text, at, host = "mac") => ({ type: "message", id: `e1-m${seq}`, session_id: sid, host, role, text, at });
const hist = (sid, messages, extra = {}) => ({ type: "history", version: 1, session_id: sid, host: "mac", messages: messages.map(({ type, ...m }) => m), capture: { prompts: true, finals: true }, hidden: false, ...extra });

test("message frames build a thread per session, in order, without duplicates", () => {
  let st = run(initialSessions(), [snap([sess("a", "working", T), sess("b", "done", T)]), 1]);
  st = run(st, [msg(1, "a", "user", "fix the bug", T + 1), 2], [msg(2, "b", "assistant", "done", T + 2), 3], [msg(3, "a", "assistant", "**Fixed.**", T + 3), 4]);
  assert.deepEqual(threadOf(st, "mac", "a").messages.map((m) => [m.role, m.text]), [["user", "fix the bug"], ["assistant", "**Fixed.**"]]);
  assert.equal(threadOf(st, "mac", "b").messages.length, 1);
  assert.equal(threadOf(st, "mac", "a").loaded, false);
  assert.equal(st.lastMsgId, "e1-m3");
  const again = run(st, [msg(3, "a", "assistant", "**Fixed.**", T + 3), 5]);
  assert.equal(threadOf(again, "mac", "a").messages, threadOf(st, "mac", "a").messages); // a replayed frame changes nothing
  assert.deepEqual(threadOf(st, "mac", "zzz"), { messages: [], loaded: false, hidden: false });
  assert.equal(run(st, [{ type: "message", id: "x", session_id: "a", role: "system", text: "no" }, 6]), st);
});

test("history merges with live frames, marks the thread loaded and records capture", () => {
  let st = run(initialSessions(), [snap([sess("a", "working", T)]), 1], [msg(3, "a", "user", "third", T + 30), 2]);
  st = run(st, [hist("a", [msg(1, "a", "user", "first", T + 10), msg(2, "a", "assistant", "second", T + 20), msg(3, "a", "user", "third", T + 30)], { capture: { prompts: false, finals: true } }), 3]);
  const t = threadOf(st, "mac", "a");
  assert.deepEqual(t.messages.map((m) => m.text), ["first", "second", "third"]);
  assert.equal(t.loaded, true);
  assert.deepEqual(st.capture, { prompts: false, finals: true });
  st = run(st, [hist("a", [], { hidden: true }), 4]);
  assert.equal(threadOf(st, "mac", "a").hidden, true);
  assert.equal(threadOf(st, "mac", "a").messages.length, 3); // kept what it had
});

test("threads keep the newest THREAD_MAX messages and leave with their session; snapshots are counted", () => {
  let st = run(initialSessions(), [snap([sess("a", "working", T)]), 1]);
  const many = Array.from({ length: THREAD_MAX + 5 }, (_, i) => msg(i + 1, "a", i % 2 ? "assistant" : "user", `m${i}`, T + i));
  st = run(st, [hist("a", many), 2]);
  const t = threadOf(st, "mac", "a").messages;
  assert.equal(t.length, THREAD_MAX);
  assert.equal(t[0].text, "m5");
  assert.equal(st.snapshots, 1);
  st = run(st, [snap([sess("a", "done", T + 1)]), 3]);
  assert.equal(st.snapshots, 2); // a reconnect: the open thread re-reads its history
  assert.equal(threadOf(st, "mac", "a").messages.length, THREAD_MAX);
  st = run(st, [snap([]), 4]);
  assert.deepEqual(st.threads, {});
});

test("mergeMessages sorts late arrivals by time, then id", () => {
  const a = [msg(1, "a", "user", "1", T), msg(3, "a", "user", "3", T + 30)].map(({ type, ...m }) => m);
  const out = mergeMessages(a, [msg(2, "a", "assistant", "2", T + 20)].map(({ type, ...m }) => m));
  assert.deepEqual(out.map((m) => m.text), ["1", "2", "3"]);
  assert.equal(messageSeq("abc-m42"), 42);
  assert.equal(messageSeq("abc-42"), 0);
});

// ---- markdown subset (markdown.ts): parsed as data, never HTML
test("a removed frame drops the row and its thread; a late replay or an unknown session only advances the id", () => {
  const msg = (id, sid) => ({ type: "message", id, session_id: sid, host: "mac", role: "user", text: "hi", at: T });
  let st = run(initialSessions(), [snap([sess("a", "done", T), sess("b", "ended", T + 5)]), 1], [msg("e-m1", "b"), 2]);
  assert.ok(threadOf(st, "mac", "b").messages.length);
  st = run(st, [{ type: "removed", id: "e-7", session_id: "b", host: "mac", title: null, cwd_name: "B", from: "ended", at: T + 600_000, reason: "expired" }, 3]);
  assert.deepEqual(Object.keys(st.rows), [sessionKey("mac", "a")]);
  assert.equal(threadOf(st, "mac", "b").messages.length, 0);
  assert.equal(st.lastId, "e-7");
  // a replayed removal older than the row (the session was listed again since) keeps it
  st = run(st, [tr("e-8", "b", null, "working", T + 700_000), 4], [{ type: "removed", id: "e-6", session_id: "b", host: "mac", from: "done", at: T + 10, reason: "dismissed" }, 5]);
  assert.equal(st.rows[sessionKey("mac", "b")].state, "working");
  assert.equal(st.lastId, "e-6");
  const same = run(st, [{ type: "removed", id: "e-6", session_id: "zz", host: "mac", at: T }, 6]);
  assert.equal(same, st); // unknown session, same id: nothing changes
  // this viewer's own dismiss (no id, no at): removed at once, the resume id kept
  st = run(st, [{ type: "removed", session_id: "a", host: "mac" }, 7]);
  assert.equal(st.rows[sessionKey("mac", "a")], undefined);
  assert.equal(st.lastId, "e-6");
});

test("duplicate titles: rows sharing a title are marked for a short id", () => {
  const rows = [sess("bae15e6b-1", "working", T, { title: "AI WATCH" }), sess("f6b1161c-2", "done", T, { title: "AI WATCH" }), sess("c", "done", T, { title: "Other" }), sess("d", "done", T, { title: "Other", host: "pc" })];
  const d = duplicateTitles(rows);
  assert.deepEqual([...d].sort(), [sessionKey("mac", "bae15e6b-1"), sessionKey("mac", "f6b1161c-2"), sessionKey("mac", "c"), sessionKey("pc", "d")].sort());
  assert.equal(duplicateTitles([rows[0], rows[2]]).size, 0);
  assert.equal(shortId("f6b1161c-631b-4a17"), "f6b1161c");
});

test("markdown: code fences, lists, inline marks and safe links only", () => {
  const b = parseMarkdown("# Title\n\nSome **bold** and `code` and *em*.\nline two\n\n```ts\nconst x = 1 < 2;\n```\n\n- one\n- [two](https://example.com)\n\n1. a\n2. b\n\n> quoted\n\n---\n[bad](javascript:alert) <script>x</script>");
  assert.deepEqual(b.map((x) => x.t), ["h", "p", "code", "list", "list", "quote", "hr", "p"]);
  assert.deepEqual(b[2], { t: "code", lang: "ts", v: "const x = 1 < 2;" });
  const p = b[1].c;
  assert.deepEqual(p.map((x) => x.t), ["text", "strong", "text", "code", "text", "em", "text", "br", "text"]);
  assert.deepEqual(b[3].items[1], [{ t: "link", href: "https://example.com", c: [{ t: "text", v: "two" }] }]);
  assert.equal(b[4].ordered, true);
  const last = b[7].c;
  assert.ok(last.every((x) => x.t === "text")); // the javascript: link and the tag stay plain text
  assert.equal(last.map((x) => x.v).join(""), "[bad](javascript:alert) <script>x</script>");
  assert.equal(safeHref("javascript:alert(1)"), null);
  assert.equal(safeHref("mailto:a@b.c"), "mailto:a@b.c");
  assert.deepEqual(parseInline("see https://x.io/a."), [{ t: "text", v: "see " }, { t: "link", href: "https://x.io/a", c: [{ t: "text", v: "https://x.io/a" }] }, { t: "text", v: "." }]);
  assert.deepEqual(parseMarkdown("```\nunclosed\nblock"), [{ t: "code", lang: "", v: "unclosed\nblock" }]);
  assert.deepEqual(parseInline("snake_case_name stays"), [{ t: "text", v: "snake_case_name stays" }]);
});
