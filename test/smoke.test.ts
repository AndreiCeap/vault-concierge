// The one live test (ONECLAW_SMOKE=1, real keys in .env). About 4 1Claw calls + 2 Gemini calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ask } from "../src/concierge.ts";

test("live: lists vaults through the SDK MCP tool", { skip: process.env.ONECLAW_SMOKE !== "1" }, async () => {
  const lines: string[] = [];
  const answer = await ask("Name my vaults.", (s) => lines.push(s));
  assert.match(lines.join("\n"), /oneclaw_list_vaults/);
  assert.match(answer, /langchain-vault-agent/);
});
