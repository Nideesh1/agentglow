# AgentGlow

**Live 3D views of your agent system, driven only by OpenTelemetry.** Every agent is a glowing instance that is
born when its span starts, pulses on each LLM call, fires tool/MCP/graph packets, delegates to subagents, and fades
when its span ends. Works with LangChain, LangGraph (incl. `langgraph-supervisor`), deepagents, the OpenAI Agents SDK
(`agentglow[openai-agents]`), Hatchet workflows, Claude Code (via hooks), and any agent framework that emits OTel spans.

![AgentGlow - neural theme](https://raw.githubusercontent.com/Nideesh1/agentglow/main/docs/media/hero.webp)

7 themes:

| | | |
|:-:|:-:|:-:|
| ![neural](https://raw.githubusercontent.com/Nideesh1/agentglow/main/docs/media/neural.jpg) **neural** | ![constellation](https://raw.githubusercontent.com/Nideesh1/agentglow/main/docs/media/constellation.jpg) **constellation** | ![orbit](https://raw.githubusercontent.com/Nideesh1/agentglow/main/docs/media/orbit.jpg) **orbit** |
| ![atom](https://raw.githubusercontent.com/Nideesh1/agentglow/main/docs/media/atom.jpg) **atom** | ![flow](https://raw.githubusercontent.com/Nideesh1/agentglow/main/docs/media/flow.jpg) **flow** | ![bubblechamber](https://raw.githubusercontent.com/Nideesh1/agentglow/main/docs/media/bubblechamber.jpg) **bubblechamber** |
| ![fireworks](https://raw.githubusercontent.com/Nideesh1/agentglow/main/docs/media/fireworks.jpg) **fireworks** | | |

## Quickstart

```bash
uvx agentglow serve                  # → http://localhost:8100 (gallery at /, scenes at /neural, /orbit, …)
uv add "agentglow[langchain]"        # in your agent project (or: uv pip install "agentglow[langchain]")
# pip install "agentglow[langchain]" also works
```

```python
import agentglow
agentglow.watch()                    # call once, before your agents run

# ... run your LangGraph / deepagents / Hatchet code as usual
```

That's it. `watch()` reuses your global OpenTelemetry `TracerProvider` (Langfuse or other exporters keep working),
or installs one, adds a `LiveSpanProcessor` that streams span **starts and ends** to the server in ~50 ms batches
from a background thread (never blocks, drops silently if the server is down), and turns on the OpenInference
LangChain and OpenAI Agents instrumentations, MCP trace-context propagation and Hatchet instrumentation when those
packages are installed (extras: `[langchain]`, `[openai-agents]`, `[mcp]`, `[hatchet]`).

## What gets drawn

| Span | Becomes |
|---|---|
| LangGraph / deepagents agent graph (span named after `create_deep_agent(name=...)`) | an agent instance |
| deepagents subagent (runs under the `task` tool) | a smaller child instance, with delegation + result messages |
| LLM span (OpenInference `LLM`, `gen_ai.operation.name=chat`) | "thinking" + a pulse sized by tokens |
| Tool span | a tool event on the owning agent |
| `mcp.server.name` / `agentglow.mcp.server` (+ `agentglow.mcp.resource`, `agentglow.mcp.resource_kind`) | an MCP satellite with a live tether while the call is pending |
| `db.system` (+ `agentglow.graph.nodes`, `agentglow.db.op`) | graph read/write flares on a side knowledge graph, shown only once used |
| Hatchet step run (`hatchet.workflow_run_id`, `hatchet.step_name`) or `agentglow.step` | run lanes and steps |

Optional attributes you can set on your own spans: `agentglow.agent` (mark a span as an agent, value = name),
`agentglow.run.id`, `agentglow.run.topic`, `agentglow.step`, `agentglow.final` (final answer text).

Announce MCP servers before they are called: `agentglow.register_mcp("analytics", {"snowflake": "warehouse", "spark": "spark"})`.

## Your whole backend (0.4.0)

```python
agentglow.watch(app=fastapi_app)                 # FastAPI / Starlette (mounted sub-apps too): service node + req/s halo
agentglow.watch(broker=faststream_broker)        # FastStream: publish -> consume comets between services
agentglow.watch(mcp=fastmcp_server)              # FastMCP: its DB / HTTP calls become its backends
agentglow.pulse("billing", "invoice.paid", status=200, duration_ms=12)   # no OTel: POST /v1/events in the background
```
DB / cache / HTTP calls become resource nodes, requests open past 3 s become job nodes with a timer, replicas show as
`×N`, failed publishes fizzle. Backend mode is **strict privacy by default**: only route templates, methods, status
codes, hosts, DB system / operation, message destinations, model names, token counts and `agentglow.*` labels leave the
process (`privacy="standard"`, `allow=`, `allow_message_keys=`, `ignore=`, `scrub=` to tune; docs/SPEC.md "Privacy").

Generic primitives for what a trace does not say: `session`, `stage`, `progress`, `capacity`, `rejected`, `pool` /
`lease`, `inference`, `job`, `link` / `complete`, `fallback`, `gate`, `backlog`, `lifecycle`, `metric`, `event`,
`cache`, `mark_error` / `mark_outcome`. One call each, numbers / ids / short labels only (docs/SPEC.md "Generic primitives").

## Hand-written agent loops (manual API)

No framework? Wrap your own loop. Each call is a plain OpenTelemetry span with the hint attributes below, so it works
with `watch()` (agents appear the moment they start, even if they live for minutes) and with OTLP exporters. Without
any TracerProvider every call is a cheap no-op. Context rides in contextvars: asyncio tasks created inside inherit it.

```python
import agentglow
agentglow.watch()

async def handle_call(call_id):                      # one asyncio task per phone call
    async with agentglow.run(topic="Inbound call", run_id=call_id, scope=clinic_id):
        async with agentglow.agent("receptionist") as a:
            a.llm(model="gpt-realtime", tokens_in=812, tokens_out=64)   # one finished turn (or `with agentglow.llm(...) as l: l.set_tokens(i, o)`)
            with agentglow.tool("lookup_patient", args={"phone": "+1-555-0100"}) as t:
                with agentglow.mcp("clinic-db", tool="query", resource="Postgres", kind="db"):
                    ...
                t.result("found")
            async with agentglow.agent("scheduler", task="find a slot") as s:  # nested agent = subagent
                with agentglow.graph("write", nodes=["Appointment"]): ...
                s.final("Tue 10:30")                  # subagent: result message to its parent
            a.final("Booked Tue 10:30")               # top-level agent: the run's final text
```

| | |
|---|---|
| `agentglow.run(topic, run_id=None, scope=None, workflow=None)` | a run (always a new trace); `scope` tags every span inside; `.final(text)` |
| `agentglow.agent(name, final=None, task=None, parent=None)` | an agent; inside another agent (or `parent=`) it is a subagent, `task` = delegation text; `.llm()`, `.say()`, `.final()`, `.tool()`, `.mcp()`, `.graph()`, `.agent()` |
| `agentglow.llm(model, tokens_in=None, tokens_out=None)` | an LLM turn (context manager, `.set_tokens(in, out)`); `a.llm(..., latency_ms=)` records a finished one |
| `agentglow.tool(name, args=None)` / `agentglow.mcp(server, tool, resource, kind)` / `agentglow.graph(op, nodes)` | tool call / MCP or backend call / graph read or write on the current agent; `.result(value)` |
| `agentglow.skill(name)` | a skill ring on the current agent while the block runs |
| `agentglow.decision(kind, question, ...)` / `agentglow.decided(kind, question, result, p, latency_ms=)` | a fast structured decision (`choice` / `score` / `noul`; purpose `route` / `guard` / `check`): route fans, guard gates, check rings |
| `agentglow.order(side, qty, price=None, status="would_place", dry_run=True)` | a BUY / SELL / YES / NO chip (`dry_run` = paper) |
| `@agentglow.traced_agent("name")`, `@agentglow.traced_tool("name", capture_args=False)` | decorators for sync and async functions; `agentglow.current_agent()` inside |

Text you pass (`say`, `final`, `task`, `args`) is shown in the UI after the secret scrub only: keep PHI/PII out of it.

## Options

```
agentglow serve [--host 0.0.0.0] [--port 8100] [--falkor redis://localhost:6379/<graph>] [--secret S] [--ingest-key K]
```

| | |
|---|---|
| `agentglow.watch(url=None, *, instrument=True, service_name=None, api_key=None, app=None, broker=None, mcp=None, privacy=None, ignore=None, ignore_defaults=None, allow=(), allow_message_keys=(), error_messages=False, scrub=None, pii_patterns=None, propagate=None, backlog=False)` | `url` from `AGENTGLOW_URL`, else `http://localhost:8100`; `api_key` from `AGENTGLOW_API_KEY` (sent as `x-api-key`); `app` / `broker` / `mcp` = backend mode (strict privacy by default) |
| `--ingest-key K` / `AGENTGLOW_INGEST_KEY` | ingest endpoints (`/v1/live`, `/v1/traces`, `/v1/events`, `/v1/claude-code`, `/live/topology`) require `x-api-key: K` (or `Authorization: Bearer K`), else 401; comma-separate keys to rotate; unset = open (dev). OTel exporters: `OTEL_EXPORTER_OTLP_HEADERS="x-api-key=K"` |
| `POST /v1/live` | span start/end batches from `watch()` |
| `POST /v1/events` | flat events (one object or an array) for services and primitives, no OTel needed |
| `POST /v1/traces` | standard OTLP/HTTP (protobuf or JSON) - point any OTel SDK or Collector here (ended spans only) |
| `GET /live/stream` | SSE world events; new viewers get MCP topology + runs still in progress |
| `GET /live/graph` | graph sample for the scenes from FalkorDB (`--falkor` / `AGENTGLOW_FALKOR_URL`), else an empty graph |
| `POST /v1/claude-code` | Claude Code HTTP hooks → its main agent + subagents in 3D (see `examples/claude-code`) |
| `GET /v1/ws`, `GET /v1/sessions` | Claude Code session status feed (below; `/v1/sessions/stream` = SSE fallback) |
| `GET /v1/sessions/{id}/messages` | one session's chat history (prompts / replies, opt-in capture; below) |
| `GET /live/health` | `{ok, version, ui, run, approve, auth, ingest_auth, prompts, finals}` (+ counts for a valid viewer) |
| `POST /live/run` `{topic, scope?, workflow?}` | optional: forwards to `AGENTGLOW_RUN_WEBHOOK` (your trigger endpoint) and returns its JSON, e.g. `{run_id}`; health reports `run: true` and the UI shows "▶ Run agents" only when it is set. `GET /live/run` proxies the webhook's `GET` (`{workflows: [{id, label, topic}]}`) for the HUD's workflow picker |
| `POST /live/approve` `{run_id, agent_id?, step?, approve, note?}` | optional: forwards a human's approve / reject of an open wait to `AGENTGLOW_APPROVE_WEBHOOK`; health reports `approve: true` and the HUD shows Approve / Reject on agents waiting on a human only when it is set (docs/SPEC.md) |

Embed in your own React app: `npm i agentglow` → `<AgentScene theme="neural" source="http://localhost:8100" />`.

## Claude Code session status feed

One plain status per Claude Code session, for a voice assistant or a menu bar ("AI Watch: done.", "Kalshi: needs
you."), from the same hooks as the 3D view:

```python
import json, websockets                                   # any WebSocket client
async with websockets.connect("ws://localhost:8100/v1/ws") as ws:
    snap = json.loads(await ws.recv())                    # {"type": "sessions", "version": 1, "host", "sessions": [...]}
    await ws.send(json.dumps({"type": "resume", "after": last_id}))   # optional: transitions missed while away
    async for msg in ws:                                  # {"type": "transition", "id", "session_id", "host", "title",
        m = json.loads(msg)                               #  "cwd_name", "from", "to", "at", "last_message"?, "needs"?}
```
Each session: `{session_id, host, title, cwd_name, state, since, last_message, needs}` (`GET /v1/sessions` gives the
same snapshot over HTTP; `host` = `AGENTGLOW_HOSTNAME`, else the hostname).
`state`: `working`, `done` (Stop, then 3 s quiet (`AGENTGLOW_DONE_AFTER_S`) with no background task still running),
`needs_you` (a permission prompt or MCP question; `needs` = Claude Code's text), `failed` (StopFailure), `idle`,
`ended`. Transitions are state changes only; `{"type": "resume", "after": <id>}` replays the ones you missed.
`last_message` (the last reply, redacted, one line, max 500 chars) is `null` unless the server runs with
`AGENTGLOW_CAPTURE_FINALS=1` (replies only, never prompts) on `127.0.0.1`, or with an ingest key (then only callers
sending `x-api-key` get it). Contract: docs/SPEC.md "Session feed".

Chat history (the `/sessions` page): each user prompt (with `AGENTGLOW_CAPTURE_PROMPTS=1`, loopback only) and each
assistant reply (with final capture) is kept as `{id, session_id, host, role, text, at}` (full text, redacted, max
20000 chars, last 200 per session, in memory). `GET /v1/sessions/{id}/messages?after=<id>` reads it; the WebSocket
sends `{"type": "message", ...}` frames live (and replays them on `{"type": "resume", "messages_after": <id>}`).
Same auth and ingest-key gate as `last_message`.

## Show each user only their agents

```python
with agentglow.scope(user.id):   # or agentglow.set_scope(user.id); tags every span started inside
    run_agents()
token = agentglow.make_token(os.environ["AGENTGLOW_SECRET"], scope=user.id)  # for <AgentScene scope token />
```
With `--secret` / `AGENTGLOW_SECRET`, `/live/stream`, `/live/graph`, `/live/run` and `/live/approve` need `Authorization: Bearer <token>`
and each viewer sees only its token's scope (or run; no scope and no run = admin). Without a secret (dev), the
`X-AgentGlow-Scope` / `X-AgentGlow-Run` headers or `?run=` on the stream filter. Claude Code hooks: add `?scope=...`
to the hook URL. Token format and details: docs/SPEC.md "Scopes & auth".

## Scale

Agents are always centered; graph and MCP servers are side resources that appear only when used. The camera batches
spawns into one smooth zoom.

Above 12 live agents the scenes auto-group older runs into clickable clusters and keep the newest ~10 in full
detail (~60 fps with 500 live agents).

## Deploying

State is in memory (no Redis). Run **exactly one** server per environment - on Kubernetes a Deployment with
`replicas: 1` plus a Service; point every worker's `AGENTGLOW_URL` at that Service.

MIT licensed · https://github.com/Nideesh1/agentglow
