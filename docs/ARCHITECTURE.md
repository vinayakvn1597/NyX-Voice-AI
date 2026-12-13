# NYX architecture

NYX is a voice-capable agent built stage by stage in TypeScript. The agent, its tools and every secret run on your machine;
the UIs are thin clients that send goals and draw the events that come back.

## System

```mermaid
flowchart LR
  subgraph Clients
    L["Local pages<br/>public/index.html, traces.html"]
    V["Lovable web app<br/>(separate repo, hosted by Lovable)"]
    C["CLI<br/>npm run agent"]
  end
  subgraph Harness["Harness on your machine (127.0.0.1:8787)"]
    S["server.ts<br/>WebSocket + read-only HTTP API"]
    A["loop.ts / agent-loop.ts<br/>agent loop + token budget"]
    O["orchestrate.ts<br/>planner + sub-agents"]
    R["registry.ts<br/>validation, timeouts, approvals, taint"]
    T["Tools<br/>files, memory, calculator, time, web, calendar, connectors"]
    Vx["voice/<br/>live speech"]
  end
  M["Model<br/>Gemma via OpenRouter, or Claude"]
  X["Outside services<br/>web, iCal, GitHub, Slack"]
  D["Deepgram<br/>speech-to-text, text-to-speech"]
  L <-->|goals, events, approvals, audio| S
  V <-->|same protocol, allowed origins only| S
  C --> A
  S --> A
  A <--> M
  A --> R
  A --> O --> R
  R --> T --> X
  S <--> Vx <--> D
```

## One run

```mermaid
sequenceDiagram
  participant U as You (typed or spoken)
  participant S as Server
  participant A as Agent loop
  participant M as Model
  participant R as Tool registry
  U->>S: run {goal}
  S->>A: runAgent(goal)
  A->>A: recall saved memories, check token budget
  loop until a final answer (or budget / cancel)
    A->>M: messages + tool specs
    M-->>A: text or tool calls
    A->>R: execute tool call
    R->>R: exists? valid arguments? needs approval?
    opt a write, or risky after private/untrusted data
      R->>U: approval_request (exact arguments)
      U-->>R: approve / deny
    end
    R-->>A: result (size-capped)
  end
  A-->>S: final answer + usage
  S-->>U: events stream throughout
```

## Modules

| Area | Files | Job |
|---|---|---|
| Agent | `src/loop.ts`, `agent-loop.ts`, `orchestrate.ts` | Loop, history, budget, NYX voice persona, planner and least-privilege sub-agents |
| Models | `src/provider.ts`, `providers/`, `retry.ts` | One interface for OpenRouter (Gemma) and Claude |
| Tools | `src/registry.ts`, `tools.ts`, `web.ts`, `calendar.ts`, `connectors.ts` | Tool definitions and the single gate they all pass through |
| Safety | `src/approvals.ts`, `audit.ts` | Human approval (fails closed), audit log |
| Memory | `src/memory.ts` | Long-term notes and recall |
| Transport | `src/server.ts`, `events.ts`, `trace-api.ts` | WebSocket protocol, event stream, read-only trace and connector status API |
| Voice | `src/voice.ts`, `src/voice/` | Spoken answers, live speech with barge-in, female/male voice |
| Quality | `src/trace.ts`, `src/eval.ts`, `src/evals/`, `evals/`, `contract/` | Record/replay, graders, LLM judge, UI contract tests |

## Trust boundaries

- **Network:** the server listens on `127.0.0.1` only. Browser pages must be on the `WS_ALLOWED_ORIGINS` list, and the HTTP API also checks the `Host` header.
- **Untrusted content:** files, web pages, calendar entries and issue titles are data, never instructions. Reading them marks the run as tainted.
- **Private data:** once a run has read private data, contacting the web needs approval, so it cannot be smuggled out in a URL.
- **Writes:** writing files and posting to GitHub or Slack always need approval. With nobody able to approve, they are blocked.
- **Web fetch:** private and loopback addresses are refused, including after redirects and DNS lookup.
- **Connectors:** tokens come only from `.env`, targets are limited to an allow-list, and the status API returns variable names, never values.

## Not included in this repository

The Lovable web app lives in its own Lovable project. This repository holds the prompt that generated its first version
(`docs/lovable-prompt.md`) and a copy of its state and trace logic used by the contract tests (`contract/`).
`.env`, `logs/`, `memory/` and `node_modules/` are never committed.
