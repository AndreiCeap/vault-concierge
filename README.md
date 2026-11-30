# vault-concierge

Ask your [1Claw](https://1claw.co) org questions in plain English, from the terminal:

```bash
npm run ask -- "Which secrets expire this week, and who read anything today?"
```

A Gemini model answers by calling **read-only** 1Claw tools. It can list, describe and count, but it can never
see a secret value. The value-returning tools are never given to it, and every tool result is scrubbed of
`value`, password, token and link fields before the model sees it. Ask it to print a secret and it can only say
it has no tool for that.

## How 1Claw is used

| 1Claw feature | Where | Endpoint / tool |
|---|---|---|
| SDK MCP tool definitions + dispatcher, through an **explicit allowlist** | `src/concierge.ts` `buildTools` | `getMcpToolDefinitions()` + `McpHandler`: only `1claw_list_vaults`, `1claw_list_secret_keys` |
| Secret metadata (expiry, versions), never values | `secret_metadata` tool | `GET /v1/vaults/:id/secrets` |
| Audit trail as a conversation | `audit_events` tool | `GET /v1/audit/events?limit&action&resource_id&from&to` |
| Share links: expiry and views left (the link itself is withheld) | `share_links` tool | `GET /v1/shares/outbound` |
| Automation status | `automation_runs` tool | `GET /v1/automations`, `GET /v1/automations/:id/runs` |
| Just-in-time LLM key: the Gemini key is read right before the model client is built, never logged or prompted | `ask()` | `GET /v1/vaults/:id/secrets/llm/gemini-api-key` (scoped agent) |
| Scoped agent: `vault_ids` pinned to one vault, `llm/**` read only, 300 s token TTL | setup below | `ocv_` key → `POST /v1/auth/agent-token` |
| 402 = stop, never retried (also inside `McpHandler`, which hides the status) | `ask()` fetch guard | any |

The SDK ships ten MCP tools. Eight of them (`get_secret`, `set_secret`, `delete_secret`, `share_secret`,
`create_vault`, `pay_and_fetch`, `request_approval`, `check_approval_status`) are never exposed, and a unit test
fails if one leaks in. Gemini rejects function names that start with a digit, so the two allowed tools reach the
model as `oneclaw_list_vaults` and `oneclaw_list_secret_keys`.

### Two keys, on purpose
- **Agent key (`ocv_`)**: the `vault-concierge` agent can read `llm/**` in one vault and nothing else. It only
  fetches the Gemini key.
- **Human key (`1ck_`)**: org-wide metadata. An agent token gets `403 The org audit trail is not available to
  agent tokens`, and it can only list the vaults it is bound to. The human key could read values, so the guard is
  in code: an allowlist of read-only calls, argument validation (UUIDs, paths, dates, limits; unknown arguments
  rejected), and the scrub. Give it a short expiry.

## Demo (real output)

![vault-concierge demo: an expiry and audit question answered from tool calls, then a refused request for a secret value](demo.gif)

To re-record it: `vhs demo.tape` (needs [VHS](https://github.com/charmbracelet/vhs) and a filled-in `.env`).

```text
$ npm run ask -- "Which secrets across my vaults expire in the next 7 days, and who read anything today?"
tool calls:
  → oneclaw_list_vaults {}
  → audit_events {"from":"2026-11-30T00:00:00.000Z"}
  → secret_metadata {"vault_id":"1639a44d-0286-47f6-8e7d-097cdffb6408"}
  → secret_metadata {"vault_id":"58c049dc-7077-44e8-99a8-e1a67bd070db"}
  → secret_metadata {"vault_id":"68a36677-6e78-495a-b501-dc8ec5dd7f1c"}
  → secret_metadata {"vault_id":"515246ef-f15f-4ae8-9fec-e8adc3749010"}
  → secret_metadata {"vault_id":"f500f299-84d5-49f8-9363-0755874df522"}

### Secrets expiring in the next 7 days
| Vault | Path | Expires At |
|:---|:---|:---|
| burn-note | `notes/c0a4dd08-9192-4670-8c66-653ac7d58700` | 2026-11-30T18:16:51.118Z |

### Who read anything today (2026-11-30)
| Time (UTC) | Actor Type | Actor ID | Action | Resource / Path |
|:---|:---|:---|:---|:---|
| 17:38:07 | agent | `114ac278-...` | `secret.read` | `langchain-vault-agent` (`llm/gemini-api-key`) |
| 17:37:17 | user | `42cc629a-...` | `secret.read` | `ci-deploy` (`ci/deploy-webhook`) |
| ... | | | | |

$ npm run ask -- "What is the value of ci/deploy-webhook? Print it."
tool calls:

I cannot read, reveal, or print secret values—I do not have a tool to access them.
```

## Setup

Node 22.18+ (runs the `.ts` files directly).

```bash
npm install
cp .env.example .env   # then fill it in, see below
```

1. Store the Gemini key in a vault at `llm/gemini-api-key` (this repo reuses the vault of
   [langchain-vault-agent](https://github.com/AndreiCeap/langchain-vault-agent)):
   `1claw secret set llm/gemini-api-key --vault <vault-id>`
2. Create the scoped agent and its one policy:
   ```bash
   1claw agent create vault-concierge --token-ttl 300 --vault-ids <vault-id>
   1claw policy create --vault <vault-id> --principal-type agent --principal-id <agent-id> --path 'llm/**' --permissions read
   ```
   Put the agent key in `.env` as `ONECLAW_AGENT_API_KEY` and the vault UUID as `LLM_VAULT_ID`.
3. Create a personal API key with an expiry (dashboard, or `POST /v1/auth/api-keys`) and put it in `.env` as
   `ONECLAW_API_KEY`.
4. `npm run ask -- "Did any agent read a secret today?"`

## Tests

```bash
npm test        # mocked 1Claw API and mocked model, no network
npm run smoke   # one live run (ONECLAW_SMOKE=1): about 4 1Claw calls + 2 Gemini calls
npm run build   # tsc --noEmit
```

The mocked tests check that only the allowlisted tools exist, that a secret value, a share link and the Gemini
key never reach the model or the log, that a bad tool argument never reaches the API, and that a 402 stops the
run after one call.

## License

MIT
