import { test } from "node:test";
import assert from "node:assert/strict";
import { getMcpToolDefinitions } from "@1claw/sdk/mcp";
import { mockApi, mockModel, capture, VAULT, GEMINI_KEY } from "./mock.ts";
import { ask, buildTools, scrub, check, MCP_ALLOWLIST } from "../src/concierge.ts";
import { createClient } from "@1claw/sdk";

test("only allowlisted SDK MCP tools reach the model; no value-returning tool", () => {
  const names = Object.keys(buildTools(createClient({ baseUrl: "http://mock.local", apiKey: "k" }), () => {})).sort();
  assert.deepEqual(names, ["audit_events", "automation_runs", "oneclaw_list_secret_keys", "oneclaw_list_vaults", "secret_metadata", "share_links"]);
  const sdk = getMcpToolDefinitions().map((d) => d.name);
  for (const n of ["1claw_get_secret", "1claw_set_secret", "1claw_delete_secret", "1claw_share_secret", "1claw_pay_and_fetch"]) {
    assert.ok(sdk.includes(n), `SDK still ships ${n}`);
    assert.ok(!names.includes(n.replace("1claw_", "oneclaw_")) && !MCP_ALLOWLIST.has(n), `${n} must not be exposed`);
  }
});

test("scrub deletes values, passwords, tokens and links at any depth", () => {
  const out = scrub({ path: "a/b", value: "x", secret_id: "id1", nested: [{ share_url: "https://l", password: "p", webhook_token: "t", ok: 1 }] });
  assert.deepEqual(out, { path: "a/b", secret_id: "id1", nested: [{ ok: 1 }] });
});

test("check rejects bad or unknown arguments", () => {
  assert.deepEqual(check({ vault_id: VAULT, prefix: "ci/", limit: null }), { vault_id: VAULT, prefix: "ci/" });
  assert.throws(() => check({ vault_id: "../../admin" }), /invalid argument vault_id/);
  assert.throws(() => check({ limit: 500 }), /invalid argument limit/);
  assert.throws(() => check({ key: "ci/deploy-webhook" }), /invalid argument key/);
});

test("answers from tool calls; Gemini key read JIT; no value or link reaches the model", async () => {
  const calls = mockApi({
    "GET /v1/vaults": () => [200, { vaults: [{ id: VAULT, name: "ci-deploy", description: "" }] }],
    [`GET /v1/vaults/${VAULT}/secrets`]: () => [200, { secrets: [{ id: "s1", path: "ci/deploy-webhook", type: "api_key", version: 2, metadata: {}, created_at: "2026-11-01T00:00:00Z", expires_at: "2026-12-03T00:00:00Z", value: "LEAKED-VALUE" }] }],
    "GET /v1/shares/outbound": () => [200, { shares: [{ id: "sh1", share_url: "https://1claw.co/s/LEAKED-LINK", recipient_type: "anyone_with_link", expires_at: "2026-12-01T00:00:00Z", max_access_count: 1 }] }],
  });
  let keySeen = "";
  const m = mockModel([["oneclaw_list_vaults", {}], ["secret_metadata", { vault_id: VAULT }], ["share_links", {}]], "ci/deploy-webhook expires 2026-12-03.");
  const out = capture();
  const answer = await ask("what expires soon?", out.log, (k) => ((keySeen = k), m.model));

  assert.equal(answer, "ci/deploy-webhook expires 2026-12-03.");
  assert.equal(keySeen, GEMINI_KEY);
  assert.match(m.seen(), /ci\/deploy-webhook/);
  assert.match(m.seen(), /2026-12-03/);
  for (const leak of ["LEAKED-VALUE", "LEAKED-LINK", GEMINI_KEY]) {
    assert.ok(!m.seen().includes(leak), `model saw ${leak}`);
    assert.ok(!out.text().includes(leak), `log printed ${leak}`);
  }
  assert.match(out.text(), /→ secret_metadata \{"vault_id":"1111/);
  assert.ok(calls.some((c) => c.startsWith("GET /v1/shares/outbound")));
});

test("a bad tool argument never reaches the API", async () => {
  const calls = mockApi({});
  const m = mockModel([["oneclaw_list_secret_keys", { vault_id: "../agents" }]]);
  await ask("list", () => {}, () => m.model);
  assert.ok(!calls.some((c) => c.includes("agents")), calls.join(", "));
  assert.match(m.seen(), /invalid argument vault_id/);
});

test("402 stops the run and is not retried", async () => {
  const calls = mockApi({ "GET /v1/vaults": () => [402, { detail: "quota" }] });
  const m = mockModel([["oneclaw_list_vaults", {}], ["oneclaw_list_vaults", {}]]);
  await assert.rejects(ask("list", () => {}, () => m.model), (e: any) => e.status === 402);
  assert.equal(calls.filter((c) => c === "GET /v1/vaults").length, 1);
});
