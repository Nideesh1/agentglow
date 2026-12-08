/**
 * The live Claude Code session feed for the Sessions page (docs/SPEC.md "Session feed"): one connection, folded by
 * the pure reducer in sessions.ts (unit-tested).
 *
 * Transport: the WebSocket `/v1/ws` (snapshot, then transitions and chat messages; after a reconnect
 * `{type: "resume", after, messages_after}`). A browser WebSocket cannot send headers, so a viewer with a token /
 * scope / run (sent as headers, never in a URL) reads the same feed over HTTP instead: `GET /v1/sessions` (snapshot) +
 * `GET /v1/sessions/stream` (SSE, resumed with Last-Event-ID). A thread's history: `GET /v1/sessions/{id}/messages`.
 */
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { authHeaders, useSceneConfig } from "./config";
import { createSseParser } from "./sse";
import { feedWsUrl, initialSessions, sessionsReducer, type FeedStatus, type SessionsState } from "./sessions";

/** what /live/health says about capture (null: unknown yet) */
export type FeedInfo = { finals: boolean | null; prompts: boolean | null; ingestAuth: boolean };

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((res) => {
    const t = window.setTimeout(res, ms);
    signal.addEventListener("abort", () => (window.clearTimeout(t), res()), { once: true });
  });
const backoff = (n: number) => Math.min(1000 * 2 ** n, 15_000) * (0.75 + Math.random() * 0.5);

export type SessionFeed = {
  st: SessionsState;
  info: FeedInfo;
  /** (re)read one session's chat history, merged into its thread */
  loadHistory: (sessionId: string) => void;
  /** remove a session from the list (DELETE /v1/sessions/{id}); every viewer gets a `removed` frame */
  dismiss: (host: string, sessionId: string) => Promise<boolean>;
};

export function useSessionFeed(enabled: boolean): SessionFeed {
  const { source, scope, run, token } = useSceneConfig();
  const [st, dispatch] = useReducer(sessionsReducer, undefined, initialSessions);
  const [info, setInfo] = useState<FeedInfo>({ finals: null, prompts: null, ingestAuth: false });
  const stRef = useRef(st);
  stRef.current = st;

  useEffect(() => {
    if (!enabled) return;
    const ctl = new AbortController();
    const { signal } = ctl;
    const headers = authHeaders({ scope, run, token });
    const deliver = (msg: unknown) => dispatch({ type: "message", msg, now: Date.now() });
    const setStatus = (status: FeedStatus) => dispatch({ type: "status", status });

    fetch(`${source}/live/health`, { headers, signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((h) => h && setInfo({ finals: h.finals === true, prompts: h.prompts === true, ingestAuth: h.ingest_auth === true }))
      .catch(() => undefined);

    // WebSocket: no headers needed (dev viewers without a filter)
    const viaWs = async () => {
      let fails = 0;
      while (!signal.aborted) {
        const code = await new Promise<number>((res) => {
          let opened = false;
          let resumed = false;
          const ws = new WebSocket(feedWsUrl(source, location));
          const stop = () => ws.close(1000);
          signal.addEventListener("abort", stop, { once: true });
          ws.onopen = () => {
            opened = true;
            fails = 0;
          };
          ws.onmessage = (e) => {
            let msg: unknown;
            try {
              msg = JSON.parse(String(e.data));
            } catch {
              return;
            }
            const { lastId, lastMsgId } = stRef.current; // what this viewer had before the reconnect
            deliver(msg);
            // a reconnect: the snapshot is the truth, then ask for the transitions and messages missed meanwhile
            if ((msg as { type?: string }).type === "sessions" && (lastId || lastMsgId) && !resumed) {
              resumed = true;
              ws.send(JSON.stringify({ type: "resume", after: lastId, messages_after: lastMsgId }));
            }
          };
          ws.onclose = (e) => {
            signal.removeEventListener("abort", stop);
            res(opened ? e.code : -1);
          };
        });
        if (signal.aborted) return;
        if (code === 1008) return setStatus("denied");
        if (code === -1) fails++;
        setStatus(code === -1 ? "unavailable" : "reconnecting");
        await wait(backoff(fails), signal);
      }
    };

    // HTTP: snapshot + SSE stream, both with the viewer's headers (missed messages: the open thread re-reads history)
    const viaHttp = async () => {
      let fails = 0;
      while (!signal.aborted) {
        const sse = createSseParser((d) => {
          try {
            const o = JSON.parse(d);
            deliver(o && (o.type === "message" || o.type === "removed") ? o : { type: "transition", ...o });
          } catch {
            /* not JSON: skip */
          }
        }, stRef.current.lastId);
        try {
          const h: Record<string, string> = { ...headers, accept: "text/event-stream" };
          if (stRef.current.lastId) h["last-event-id"] = stRef.current.lastId;
          const r = await fetch(`${source}/v1/sessions/stream`, { headers: h, cache: "no-store", signal });
          if (r.status === 401 || r.status === 403) return setStatus("denied");
          if (!r.ok || !r.body) throw new Error(`stream ${r.status}`);
          // the stream is open: now the snapshot (a transition racing it is ordered by `since` in the reducer)
          const s = await fetch(`${source}/v1/sessions`, { headers, cache: "no-store", signal });
          if (s.ok) deliver({ type: "sessions", ...(await s.json()) });
          fails = 0;
          const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            sse.feed(value);
          }
          setStatus("reconnecting");
        } catch {
          if (signal.aborted) return;
          fails++;
          setStatus("unavailable");
        }
        await wait(backoff(fails), signal);
      }
    };

    setStatus("connecting");
    void (Object.keys(headers).length || typeof WebSocket === "undefined" ? viaHttp() : viaWs());
    return () => ctl.abort();
  }, [enabled, source, scope, run, token]);

  const loadHistory = useCallback(
    (sessionId: string) => {
      fetch(`${source}/v1/sessions/${encodeURIComponent(sessionId)}/messages`, { headers: authHeaders({ scope, run, token }), cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((h) => h && dispatch({ type: "message", msg: { ...h, type: "history" }, now: Date.now() }))
        .catch(() => undefined);
    },
    [source, scope, run, token],
  );

  const dismiss = useCallback(
    async (host: string, sessionId: string) => {
      try {
        const r = await fetch(`${source}/v1/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE", headers: authHeaders({ scope, run, token }) });
        if (!r.ok && r.status !== 404) return false;
      } catch {
        return false;
      }
      // the frame may still be on its way (or this viewer's stream is down): drop the row now; the frame is a no-op then
      dispatch({ type: "message", msg: { type: "removed", host, session_id: sessionId }, now: Date.now() });
      return true;
    },
    [source, scope, run, token],
  );

  return { st, info, loadHistory, dismiss };
}
