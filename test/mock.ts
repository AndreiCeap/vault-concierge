// Fake 1Claw API and fake model. Never touches the network.
import { MockLanguageModelV4 } from "ai/test";

type Route = (body: any) => [number, unknown];
export const VAULT = "11111111-1111-4111-8111-111111111111";
export const LLM_VAULT = "44444444-4444-4444-8444-444444444444";
export const GEMINI_KEY = "AIza-test-gemini-key-must-never-leak";

export function mockApi(routes: Record<string, Route>) {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const key = `${init?.method ?? "GET"} ${u.pathname}`;
    calls.push(key + u.search);
    const route = routes[key]
      ?? (key === `GET /v1/vaults/${LLM_VAULT}/secrets/llm/gemini-api-key` ? () => [200, { id: "s0", path: "llm/gemini-api-key", type: "api_key", value: GEMINI_KEY, version: 1 }] : undefined)
      ?? (key.includes("/v1/auth/") ? () => [200, { access_token: "jwt", expires_in: 3600, agent_id: "a" }] : undefined);
    const [status, out] = route ? route(init?.body ? JSON.parse(String(init.body)) : undefined) : [500, { detail: `unmocked ${key}` }];
    return new Response(JSON.stringify(out), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };

/** A model that makes the given tool calls (one per step), then answers `answer`. Records every prompt it was sent. */
export function mockModel(calls: Array<[string, object]>, answer = "done") {
  const prompts: string[] = [];
  let step = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async (opts: any) => {
      prompts.push(JSON.stringify(opts.prompt));
      const call = calls[step++];
      return call
        ? { content: [{ type: "tool-call", toolCallId: `c${step}`, toolName: call[0], input: JSON.stringify(call[1]) }], finishReason: { unified: "tool-calls", raw: undefined }, usage, warnings: [] }
        : { content: [{ type: "text", text: answer }], finishReason: { unified: "stop", raw: undefined }, usage, warnings: [] };
    },
  });
  return { model, prompts, seen: () => prompts.join("\n") };
}

export function capture() {
  const lines: string[] = [];
  return { lines, log: (s: string) => lines.push(s), text: () => lines.join("\n") };
}

process.env.ONECLAW_AGENT_API_KEY = "test-agent-key";
process.env.ONECLAW_API_KEY = "test-human-key";
process.env.ONECLAW_BASE_URL = "http://mock.local";
process.env.LLM_VAULT_ID = LLM_VAULT;
