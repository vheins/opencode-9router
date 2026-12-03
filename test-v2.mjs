import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const packageJson = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
const require = createRequire(import.meta.url);

assert.equal(packageJson.exports["./server"].default, "./dist/index.js");
assert.ok(packageJson.files.includes("server.js"));

const localEntry = await import("./server.js");
assert.equal(localEntry.default.id, "9router");
assert.equal(typeof localEntry.default.setup, "function");
assert.equal(typeof localEntry.default.server, "function");
assert.equal(typeof localEntry.NineRouterPlugin, "function");

const packageEntry = await import("@vheins/opencode-9router/server");
assert.equal(packageEntry.default.id, "9router");
assert.equal(typeof packageEntry.default.setup, "function");
assert.equal(typeof packageEntry.default.server, "function");

assert.equal(require.resolve("@vheins/opencode-9router/server"), new URL("./dist/index.js", import.meta.url).pathname);

console.log("V2 entrypoint and package export checks passed");

// ── Late config-provider lifecycle ──────────────────────────
// The external plugin runs before OpenCode's internal ConfigProviderPlugin.
// Prove that models captured before config providers are visible still land on
// those providers once a `provider.updated` replay happens.

process.env.XDG_CACHE_HOME = await mkdtemp(join(tmpdir(), "opencode-9router-v2-"));
const { nineRouterV2 } = await import("./dist/v2.js");

const providerRecords = new Map();
const providerTransforms = [];
const modelTransforms = [];

const providerEditor = {
  list: () => Array.from(providerRecords.values()),
  get: (id) => providerRecords.get(id),
  add: ({ info, models }) => {
    providerRecords.set(info.id, {
      provider: info,
      models: new Map(models.map((model) => [model.id, model])),
    });
  },
  update: (id, update) => {
    const record = providerRecords.get(id);
    if (record) {
      update(record.provider);
    }
  },
  remove: (id) => {
    providerRecords.delete(id);
  },
  models: {
    set: (id, models) => {
      const record = providerRecords.get(id);
      if (record) {
        record.models = new Map(models.map((model) => [model.id, model]));
      }
    },
    update: (id, modelID, update) => {
      const record = providerRecords.get(id);
      const model = record?.models.get(modelID);
      if (model) {
        update(model);
      }
    },
    remove: (id, modelID) => {
      providerRecords.get(id)?.models.delete(modelID);
    },
  },
};

const modelEditor = {
  list: (providerID) =>
    Array.from(providerRecords.values()).flatMap((record) =>
      providerID && record.provider.id !== providerID
        ? []
        : Array.from(record.models.values()),
    ),
  get: (providerID, modelID) => providerRecords.get(providerID)?.models.get(modelID),
  update: (providerID, modelID, update) => {
    const record = providerRecords.get(providerID);
    if (!record) {
      return;
    }
    let model = record.models.get(modelID);
    if (!model) {
      model = {
        id: modelID,
        providerID,
        name: modelID,
        enabled: false,
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 1, output: 1 },
        status: "active",
        variants: [],
      };
      record.models.set(modelID, model);
    }
    update(model);
  },
  remove: (providerID, modelID) => {
    providerRecords.get(providerID)?.models.delete(modelID);
  },
  default: {
    get: () => undefined,
    set: () => undefined,
  },
  provider: {
    list: () => Array.from(providerRecords.values()),
    get: (id) => providerRecords.get(id),
  },
};

const replayModelTransforms = () => {
  for (const transform of modelTransforms) {
    transform(modelEditor);
  }
};
const replayProviderTransforms = () => {
  for (const transform of providerTransforms) {
    transform(providerEditor);
  }
  replayModelTransforms();
};

const eventSubscribers = [];
const context = {
  options: { cache: false },
  provider: {
    list: async () => Array.from(providerRecords.values()),
    transform: async (callback) => {
      providerTransforms.push(callback);
      callback(providerEditor);
      return { dispose: () => undefined };
    },
    reload: async () => {
      replayProviderTransforms();
    },
  },
  model: {
    transform: async (callback) => {
      modelTransforms.push(callback);
      callback(modelEditor);
      return { dispose: () => undefined };
    },
    reload: async () => {
      replayModelTransforms();
    },
  },
  event: {
    subscribe: ({ signal } = {}) => ({
      async *[Symbol.asyncIterator]() {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (!signal?.aborted) {
          yield { type: "provider.updated" };
        }
      },
    }),
  },
};

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("/models/info")) {
    return new Response(JSON.stringify({ id: "model", capabilities: { tools: true } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.includes("api.json") || url.includes("models.dev")) {
    return new Response(JSON.stringify({ test: { models: {} } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  return new Response(
    JSON.stringify({
      data: [
        {
          id: "vendor/model-a",
          owned_by: "vendor",
          thinking_levels: ["none", "low", "max", "low", null, ""],
        },
        { id: "vendor/model-b", owned_by: "vendor" },
        { id: "legacy-combo", owned_by: "combo" },
        { id: "explicit-combo", owned_by: "combo", thinking_levels: [] },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let cleanup;
try {
  cleanup = await nineRouterV2.setup(context);
  await delay(10);

  // Simulate ConfigProviderPlugin registering a configured provider late.
  providerRecords.set("9router-inferhub", {
    provider: {
      id: "9router-inferhub",
      name: "Inferhub",
      activation: "enabled",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://router.test", apiKey: "test" },
    },
    models: new Map(),
  });

  const deadline = Date.now() + 2000;
  while (
    Date.now() < deadline &&
    (providerRecords.get("9router-inferhub")?.models.size ?? 0) < 4
  ) {
    await delay(20);
  }

  assert.equal(
    providerRecords.get("9router-inferhub")?.models.size,
    4,
    "late config provider should receive discovered models",
  );
  const models = providerRecords.get("9router-inferhub").models;
  assert.deepEqual(
    models.get("vendor/model-a").variants.map(({ id, body }) => [id, body?.reasoning_effort]),
    [["none", "none"], ["low", "low"], ["max", "max"]],
    "9Router's declared thinking levels should select the corresponding request effort",
  );
  assert.deepEqual(models.get("vendor/model-b").variants, []);
  assert.ok(models.get("legacy-combo").variants.some(({ id }) => id === "high"));
  assert.deepEqual(models.get("explicit-combo").variants, []);
  console.log("V2 late config-provider lifecycle checks passed");
} finally {
  globalThis.fetch = originalFetch;
  await cleanup?.();
}

const { readDiscoveryCache, readStaleDiscoveryCache } = await import("./dist/cache.js");
const cacheURL = "https://offline-router.test/v1";
const cacheDir = join(process.env.XDG_CACHE_HOME, "opencode-9router");
const cacheFile = join(cacheDir, `discovery-9router-${Buffer.from(cacheURL).toString("base64url")}.json`);
const legacyModels = { "vendor/model-a": { name: "Previously discovered model" } };
await mkdir(cacheDir, { recursive: true });
await writeFile(cacheFile, JSON.stringify({ v: 3, models: legacyModels }));
assert.equal(readDiscoveryCache(cacheURL, 60_000, "9router"), null);
assert.deepEqual(readStaleDiscoveryCache(cacheURL, "9router"), legacyModels);
