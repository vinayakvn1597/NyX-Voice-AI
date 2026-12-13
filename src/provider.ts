// STAGE 1b — THE PROVIDER LAYER
// The loop must not know which model it is talking to. Everything model-specific
// (message shapes, tool formats) lives behind this one interface.
// This is the same idea as every "harness": swap the brain, keep the body.

export type ToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
};

export type ToolCall = { id: string; name: string; args: Record<string, unknown>; argsError?: string };
export type ToolResult = { id: string; name: string; output: string; isError: boolean };

// Neutral conversation format. `raw` carries the provider's own version of the
// assistant turn so we can send it back untouched (thinking blocks, signatures…).
export type Msg =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; toolCalls: ToolCall[]; raw: unknown }
  | { role: "tool"; results: ToolResult[] };

export type Turn = {
  text: string;
  toolCalls: ToolCall[];
  raw: unknown;
  finish: "done" | "tool_use" | "refused" | "truncated";
  usage?: Usage; // what this one call consumed, if the provider reported it
};

/** Tokens are what you are billed in. Input is re-sent every call, so a long conversation costs more per step. */
export type Usage = { inputTokens: number; outputTokens: number; costUsd?: number };

export interface Provider {
  name: string;
  /**
   * If `onText` is given the provider STREAMS: it calls onText(delta) for each piece of answer text as it arrives
   * (still returning the complete Turn at the end). Without it, one request / one response, as before.
   */
  generate(args: { system: string; messages: Msg[]; tools: ToolSpec[]; signal?: AbortSignal; onText?: (delta: string) => void }): Promise<Turn>;
}

export async function createProvider(name?: string): Promise<Provider> {
  const which = (name ?? process.env.HARNESS_PROVIDER ?? "gemma").toLowerCase();
  if (which === "claude") return (await import("./providers/claude.js")).claudeProvider();
  if (which === "gemma" || which === "openrouter") return (await import("./providers/openrouter.js")).openRouterProvider();
  throw new Error(`Unknown HARNESS_PROVIDER '${which}'. Use 'gemma' or 'claude'.`);
}
