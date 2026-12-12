#!/usr/bin/env node
// Live quota smoke test against the configured CLIProxyAPI (usage endpoints only; no model generation).
// Usage: node scripts/quota-smoke.mjs [--model=<model-id>]
// Do not run while a quota 429 cooldown is active: it shares the extension's cache and admission rules.
import assert from "node:assert/strict";
import { resolveBaseUrl, resolveManagementKey } from "../lib/cpa/config.ts";
import { collectQuota } from "../lib/quota/client.ts";
import { quotaFooter } from "../lib/quota/render.ts";

const base = resolveBaseUrl();
const key = resolveManagementKey();
console.log("baseUrl:", base);
console.log("managementKey:", key ? "configured" : "NONE");
if (!key) process.exit(1);

const model = process.argv.find((arg) => arg.startsWith("--model="))?.slice("--model=".length);
const { blocks, footer, snapshot: liveSnapshot } = await collectQuota(base, key, Date.now(), null, undefined, model);
assert.ok(liveSnapshot.routes.every((route) => route.modelIds !== null), "live model registry discovery failed");
console.log("\n" + blocks.join("\n"));
console.log("\nfooter:", footer);
const discoveredIds = [...new Set(liveSnapshot.routes.flatMap((route) => route.modelIds ?? []))];
for (const id of model ? [model] : discoveredIds.slice(0, 4)) {
  console.log("routing:", id, "→", quotaFooter(liveSnapshot, id));
}
console.log("\nOK");
