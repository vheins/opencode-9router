import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discoverModels } from "./dist/discovery.js";
import { forceComboConfig } from "./dist/capabilities.js";
import { toModelInfo } from "./dist/v2-map.js";
import { NineRouterPlugin } from "./dist/plugin.js";

const baseURL = "https://router.test";
const quiet = async () => {};

function fixture(t, rows, info = {}, catalog = {}) {
  const cacheHome = mkdtempSync(join(tmpdir(), "opencode-catalog-test-"));
  const priorCacheHome = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cacheHome;
  t.after(() => {
    if (priorCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = priorCacheHome;
    rmSync(cacheHome, { recursive: true, force: true });
  });
  const lookups = [];
  t.mock.method(globalThis, "fetch", async (target) => {
    const url = new URL(target);
    if (url.origin !== baseURL) return Response.json(catalog);
    if (url.pathname === "/v1/models") return Response.json({ data: rows });
    const id = url.searchParams.get("id");
    lookups.push(id);
    return Object.hasOwn(info, id) ? Response.json(info[id]) : new Response(null, { status: 404 });
  });
  return { cacheHome, lookups, discover: (cache = false) =>
    discoverModels(baseURL, "fixture", cache, 60000, 1000, "9router", quiet) };
}

test("keeps route capabilities when per-model info is missing and model names collide", async (t) => {
  const enabled = "lan/reader";
  const disabled = "relay/reader";
  const { discover } = fixture(t, [
    { id: enabled, capabilities: { vision: true, reasoning: true, tools: true, pdf: true },
      context_length: 262144, max_completion_tokens: 64000 },
    { id: disabled, capabilities: { vision: false, reasoning: false, tools: false, audioInput: false } },
    { id: "lan/other", architecture: { input_modalities: ["text", "audio/wav", "image"], output_modalities: ["text", "image"] } },
    { id: "lan/render", input_modalities: [], output_modalities: ["image/png"], context_length: 25000 },
  ]);
  const models = await discover();
  const enabledModel = toModelInfo("9router", enabled, models[enabled]);
  assert.deepEqual(enabledModel.capabilities.input, ["text", "image", "pdf"]);
  assert.deepEqual(enabledModel.limit, { context: 262144, output: 64000 });
  assert.equal(models[enabled].reasoning, true);
  assert.deepEqual(enabledModel.variants, []);
  const disabledModel = toModelInfo("9router", disabled, models[disabled]);
  assert.deepEqual(disabledModel.capabilities.input, ["text"]);
  assert.equal(disabledModel.capabilities.tools, false);
  assert.equal(models[disabled].attachment, false);
  assert.equal(models[disabled].reasoning, false);
  assert.deepEqual(models["lan/other"].modalities, { input: ["text", "audio", "image"], output: ["text", "image"] });
  const render = toModelInfo("9router", "lan/render", models["lan/render"]);
  assert.deepEqual(render.capabilities.input, []);
  assert.deepEqual(render.capabilities.output, ["image"]);
  assert.deepEqual(render.limit, { context: 25000, output: 32000 });

  const legacyPlugin = await NineRouterPlugin({ client: { app: { log: quiet } } });
  const legacyConfig = { provider: { "9router": { options: { baseURL, cache: false } } } };
  await legacyPlugin.config(legacyConfig);
  const legacyModels = legacyConfig.provider["9router"].models;
  assert.equal(legacyModels["lan/render"].limit, undefined);
  assert.deepEqual(legacyModels[enabled].limit, { context: 262144, output: 64000 });
});

test("overrides present fields and uses legacy sources only to fill gaps", async (t) => {
  const id = "router/partial-model";
  const legacy = "router/legacy-model";
  const heuristic = "router/catalog-only";
  const { discover, lookups } = fixture(t, [
    { id, capabilities: { vision: false, audioInput: "false", contextWindow: 0 }, context_length: "42000" },
    { id: legacy }, { id: heuristic },
  ], { [legacy]: { id: legacy, capabilities: { vision: true } } }, {
    example: { models: { "partial-model": {
      id, attachment: true, modalities: { input: ["text", "image", "audio"] },
      limit: { context: 120000, output: 8000 },
    }, "catalog-only": { id: heuristic, tool_call: false } } },
  });
  const models = await discover();
  assert.deepEqual(models[id].modalities.input, ["text", "audio"]);
  assert.equal(models[id].attachment, false);
  assert.deepEqual(models[id].limit, { context: 42000, output: 8000 });
  assert.equal(models[legacy].attachment, true);
  assert.equal(models[heuristic].tool_call, true);
  assert.ok(lookups.includes(legacy));
});

test("keeps existing combo variants while applying capability overrides", async (t) => {
  const { discover } = fixture(t, [
    { id: "combo", owned_by: "combo", max_completion_tokens: 16000,
      capabilities: { vision: false, reasoning: true, tools: false, maxOutput: 128000 } },
    { id: "legacy-combo", owned_by: "combo" },
    { id: "text-only-combo", owned_by: "combo", capabilities: { reasoning: false } },
  ]);
  const models = await discover();
  assert.deepEqual(toModelInfo("9router", "combo", models.combo).capabilities.input, ["text", "audio"]);
  assert.equal(models.combo.tool_call, false);
  assert.equal(toModelInfo("9router", "combo", models.combo).limit.output, 16000);
  assert.deepEqual(models.combo.variants, forceComboConfig().variants);
  assert.ok(toModelInfo("9router", "combo", models.combo).variants.some((variant) => variant.id === "high"));
  assert.deepEqual(models["legacy-combo"].variants, forceComboConfig().variants);
  assert.deepEqual(toModelInfo("9router", "text-only-combo", models["text-only-combo"]).variants, []);
});

test("refreshes the last release's caches online and keeps their offline fallback", async (t) => {
  const { cacheHome, discover } = fixture(t, [{ id: "router/reader", capabilities: { vision: true } }]);
  const cacheDir = join(cacheHome, "opencode-9router");
  const cacheFile = join(cacheDir, `discovery-9router-${Buffer.from(baseURL).toString("base64url")}.json`);
  mkdirSync(cacheDir, { recursive: true });
  const old = { "router/reader": { name: "Reader" } };
  writeFileSync(cacheFile, JSON.stringify({ v: 3, models: old }));
  assert.equal((await discover(true))["router/reader"].attachment, true);
  assert.equal((await discover(true))["router/reader"].attachment, true);
  writeFileSync(cacheFile, JSON.stringify({ v: 3, models: old }));
  globalThis.fetch.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  assert.deepEqual(await discover(true), old);
});
