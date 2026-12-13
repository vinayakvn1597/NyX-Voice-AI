# Lovable prompt — Stage 4 graph UI (use after stage 3 works)

Paste this into Lovable. It builds the UI shell only; the brain stays in the local harness.

---

Build a dark, "neural network" style dashboard called **NYX** (originally "Jarvis"). Single page, React + Tailwind + shadcn/ui.

**Layout:** light left sidebar (logo "Jarvis", "New conversation" button, nav items: Network, Talk, Workflows, Files, Connections) and a large dark rounded canvas on the right.

**Canvas:** a glowing orb in the centre. Around it, circular nodes on a ring, each with an icon and label: Web, Files, Memory, Calculator, Clock. Draw thin lines from the orb to each node. A line glows green while that tool is running.

**Live data:** connect to a WebSocket at `ws://localhost:8787` (make the URL a constant at the top). Send `{"type":"run","goal":"..."}` from a text box under the canvas and `{"type":"cancel"}` from a Stop button. Handle these incoming JSON events (each has `seq`, `ts`, `type`):
- `run_start` → clear the feed, orb pulses
- `model_start` / `model_end` → orb "thinking" animation while between them
- `tool_start {id,name,args}` → light up the node whose name matches `name` (calculate→Calculator, read_file→Files, get_time→Clock) and its line; show a small badge
- `tool_end {id,name,ms,isError,output}` → stop glow; flash red if `isError`; increment a count badge on that node
- `final {text}` → show the answer in a card under the canvas
- `cancelled`, `error {message}` → show a toast

Also show an **Activity** drawer listing every event with its time offset, newest at the bottom.

**Security:** render all event text with plain text nodes only. Never use dangerouslySetInnerHTML.

Show a green "LIVE" pill when the socket is open and a red one when disconnected (auto-reconnect every 1.5s).

---

Note: a page served from Lovable (https) connecting to `ws://localhost` works in Chrome and Firefox but is blocked in Safari. Also add the Lovable preview origin to `WS_ALLOWED_ORIGINS` in `.env` (comma separated), or the server will refuse it by design.
