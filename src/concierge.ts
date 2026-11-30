// vault-concierge: ask your 1Claw org questions in plain English.
// The model gets read-only metadata tools only; it never sees a secret value.
//   npm run ask -- "which secrets expire in the next 7 days?"
import { createClient } from "@1claw/sdk";
import { getMcpToolDefinitions, McpHandler } from "@1claw/sdk/mcp";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { generateText, isStepCount, jsonSchema, tool, type LanguageModel, type ToolSet } from "ai";
import { fileURLToPath } from "node:url";

type Client = ReturnType<typeof createClient>;
type Args = Record<string, unknown>;

// Explicit allowlist, not a denylist: get/set/delete/share/pay/approval tools from the SDK never reach the model.
export const MCP_ALLOWLIST = new Set(["1claw_list_vaults", "1claw_list_secret_keys"]);
// Field names that hold a secret, or a link/token that would reveal one. Deleted at every depth.
const SENSITIVE = /value|secret$|password|token|private|credential|url|step_results/i;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PATH = /^[\w.\/*-]{1,200}$/;
const str = (re: RegExp) => (v: unknown) => typeof v === "string" && re.test(v);
const date = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v));
// Every tool argument the model may send, and what it must look like. Anything else is rejected.
const RULES: Record<string, (v: unknown) => boolean> = {
  vault_id: str(UUID),
  automation_id: str(UUID),
  prefix: str(PATH),
  resource_id: str(PATH),
  action: str(/^[a-z_.:-]{1,64}$/),
  from: date,
  to: date,
  limit: (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 50,
};

export function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing ${name} (see .env.example)`);
  return v;
}

const client = (keyVar: string) =>
  createClient({ baseUrl: process.env.ONECLAW_BASE_URL ?? "https://api.1claw.co", apiKey: env(keyVar) });

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Envelope<T> = { data: T | null; error: { message: string; detail?: string } | null; meta?: { status: number } };
const STOP_402 = "402 quota or payment required. Stopping (not retrying). Check `1claw billing usage`.";

function must<T>(res: Envelope<T>, what: string): T {
  if (!res.error) return res.data as T;
  const status = res.meta?.status ?? 0;
  if (status === 402) throw new ApiError(402, `${what}: ${STOP_402}`);
  throw new ApiError(status, `${what}: HTTP ${status} ${res.error.detail ?? res.error.message}`);
}

/** Deep copy with every sensitive-looking field removed. */
export function scrub(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(scrub);
  if (x && typeof x === "object")
    return Object.fromEntries(Object.entries(x).filter(([k]) => !SENSITIVE.test(k)).map(([k, v]) => [k, scrub(v)]));
  return x;
}

/** Trust boundary: validate model-supplied arguments before they reach a URL. */
export function check(args: Args): Args {
  const out: Args = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    if (v === undefined || v === null) continue;
    if (!RULES[k]?.(v)) throw new Error(`invalid argument ${k}=${JSON.stringify(v)}`);
    out[k] = v;
  }
  return out;
}

const obj = (properties: Record<string, object>, required: string[] = []) =>
  jsonSchema<Args>({ type: "object", properties, required });

/** The model's whole toolbox: 2 allowlisted SDK MCP tools + 4 read-only SDK calls. Results are scrubbed. */
export function buildTools(human: Client, log: (s: string) => void): ToolSet {
  const mcp = new McpHandler(human);
  const wrap = (name: string, fn: (a: Args) => Promise<unknown>) => async (args: Args) => {
    log(`  → ${name} ${JSON.stringify(args)}`);
    try {
      return scrub(await fn(check(args)));
    } catch (e) {
      return { error: (e as Error).message };
    }
  };

  const tools: ToolSet = {};
  for (const d of getMcpToolDefinitions().filter((d) => MCP_ALLOWLIST.has(d.name))) {
    const name = d.name.replace(/^1claw_/, "oneclaw_"); // Gemini rejects function names that start with a digit
    tools[name] = tool({
      description: d.description,
      inputSchema: jsonSchema<Args>(d.inputSchema as object),
      execute: wrap(name, async (a) => {
        const r = await mcp.handle(d.name, a);
        const text = r.content[0]?.text ?? "";
        if (r.isError) throw new Error(text);
        return JSON.parse(text);
      }),
    });
  }

  const vaultArgs = { vault_id: { type: "string", description: "Vault UUID (from oneclaw_list_vaults)" }, prefix: { type: "string", description: "Optional path prefix" } };
  tools.secret_metadata = tool({
    description: "Secret metadata in one vault: path, type, version, created_at, expires_at, is_disabled. Never values. Use for expiry questions.",
    inputSchema: obj(vaultArgs, ["vault_id"]),
    execute: wrap("secret_metadata", async (a) => {
      const { secrets } = must(await human.secrets.list(a.vault_id as string, a.prefix as string | undefined), "secret metadata");
      return secrets.map(({ path, type, version, created_at, expires_at, is_disabled }) => ({ path, type, version, created_at, expires_at, is_disabled }));
    }),
  });
  tools.audit_events = tool({
    description: "Org audit trail, newest first: who (actor_type, actor_id) did what (action, e.g. secret.read) to which resource, and when.",
    inputSchema: obj({
      limit: { type: "integer", description: "1-50, default 25" },
      action: { type: "string", description: "Filter by action, e.g. secret.read" },
      resource_id: { type: "string", description: "Filter by resource (secret path or id)" },
      from: { type: "string", description: "ISO 8601 start time" },
      to: { type: "string", description: "ISO 8601 end time" },
    }),
    execute: wrap("audit_events", async (a) => must(await human.audit.query({ limit: 25, ...a }), "audit events").events),
  });
  tools.share_links = tool({
    description: "Outbound share links: recipient type, expiry, access count vs max_access_count. The links themselves are withheld.",
    inputSchema: obj({}),
    execute: wrap("share_links", async () => must(await human.sharing.listOutbound(), "share links").shares),
  });
  tools.automation_runs = tool({
    description: "Without automation_id: list automations. With automation_id: its 10 most recent runs (status, error, times).",
    inputSchema: obj({ automation_id: { type: "string", description: "Automation UUID" } }),
    execute: wrap("automation_runs", async (a) =>
      a.automation_id
        ? must(await human.automations.listRuns(a.automation_id as string, { limit: 10 }), "automation runs")
        : must(await human.automations.list(), "automations").automations),
  });
  return tools;
}

const instructions = () =>
  `You answer questions about the user's 1Claw organization using only the tools given. Now: ${new Date().toISOString()}.
You can list vaults, secret paths and metadata, audit events, share links and automation runs.
You cannot read, reveal, create, change, share or delete secret values: you have no tool for that. If asked for a value, say so plainly.
Call oneclaw_list_vaults first when you need vault IDs. Be brief; use a small table for lists.`;

export type MakeModel = (apiKey: string) => LanguageModel;
const gemini: MakeModel = (apiKey) => createGoogleGenerativeAI({ apiKey })(process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite");

export async function ask(question: string, log: (s: string) => void = console.log, makeModel: MakeModel = gemini): Promise<string> {
  const base = process.env.ONECLAW_BASE_URL ?? "https://api.1claw.co";
  const stop = new AbortController();
  const realFetch = globalThis.fetch;
  // A 402 anywhere (including inside McpHandler, which hides the status) stops the whole run: never retried.
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await realFetch(input, init);
    if (res.status === 402 && String(input instanceof Request ? input.url : input).startsWith(base)) stop.abort(new ApiError(402, `1Claw: ${STOP_402}`));
    return res;
  }) as typeof fetch;
  try {
    const human = client("ONECLAW_API_KEY");
    // JIT: the scoped agent reads the Gemini key right before the model client is built. Never logged, never in a prompt.
    const agent = client("ONECLAW_AGENT_API_KEY");
    const key = must(await agent.secrets.get(env("LLM_VAULT_ID"), process.env.LLM_KEY_PATH ?? "llm/gemini-api-key"), "gemini key").value;
    log("tool calls:");
    const { text } = await generateText({
      model: makeModel(key),
      instructions: instructions(),
      prompt: question,
      tools: buildTools(human, log),
      stopWhen: isStepCount(8),
      abortSignal: stop.signal,
    });
    return text;
  } catch (e) {
    throw stop.signal.aborted ? stop.signal.reason : e;
  } finally {
    globalThis.fetch = realFetch;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const question = process.argv.slice(2).join(" ").trim();
  if (!question) {
    console.error('usage: npm run ask -- "<question about your 1Claw org>"');
    process.exit(2);
  }
  ask(question).then(
    (answer) => console.log(`\n${answer}`),
    (err: Error) => {
      console.error(`error: ${err.message}`);
      process.exit(1);
    },
  );
}
