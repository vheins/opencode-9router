// Regression tests for model curation (excludeModels / modelOverrides).
// Verifies:
//   1. globToRegExp: `*` wildcards work; a pattern without `*` matches the
//      exact ID only, so "NSFW" cannot drop "nsfw-chat" (substring trap).
//   2. isExcluded: case-insensitive; multiple patterns OR together; a pattern
//      that cannot compile falls back to exact equality instead of throw-all.
//   3. mergeOverride: limit merges per field (a one-field override keeps the
//      discovered counterpart); other fields replace wholesale.
//   4. applyCuration: input is never mutated (cache stores raw, curate on
//      read); empty/invalid options are tolerated (normalizeCuration).
//   5. mergeCuration (V2 option resolution): entry-level excludeModels
//      replaces the global list; modelOverrides merge per ID with the entry
//      winning. This guards the V2 passthrough that the first draft missed.
import assert from "node:assert/strict";
import {
  applyCuration,
  globToRegExp,
  isExcluded,
  mergeCuration,
  mergeOverride,
  normalizeCuration,
} from "./dist/curation.js";

console.log("=== Test 1: glob semantics (exact by default, * wildcard opt-in) ===");
assert.equal(globToRegExp("NSFW").test("NSFW"), true);
assert.equal(globToRegExp("NSFW").test("nsfw-chat"), false, "plain pattern must not substring-match");
assert.equal(globToRegExp("NSFW").test("nsfw"), true, "case-insensitive exact match");
assert.equal(globToRegExp("nvidia/*").test("nvidia/nemotron-3.5-lightning"), true);
assert.equal(globToRegExp("nvidia/*").test("ollama/glm-5.3:cloud"), false);
assert.equal(globToRegExp("*-free").test("nemotron-3.5-lightning-free"), true);
assert.equal(globToRegExp("*free*").test("cl/baidu/ernie:free"), true);
assert.equal(globToRegExp("a*b").test("aXbXb"), true, "`*` spans any run of characters");

console.log("=== Test 2: isExcluded fallback + OR semantics ===");
assert.equal(isExcluded("NSFW", ["NSFW"]), true);
assert.equal(isExcluded("nemotron-3.5-lightning-free", ["NSFW", "*-free"]), true, "any pattern excludes");
assert.equal(isExcluded("glm-5.3:cloud", ["NSFW", "*-free"]), false);
assert.equal(isExcluded("anything", []), false);
// A degenerate pattern falls back to exact equality - never "matches everything".
assert.equal(isExcluded("anything", ["**("]), false);
assert.equal(isExcluded("**(", ["**("]), true);

console.log("=== Test 3: mergeOverride keeps discovered limits it does not touch ===");
const base = {
  name: "LocalOnly",
  tool_call: true,
  limit: { context: 32768, output: 8192 },
};
const merged = mergeOverride(base, { limit: { context: 65536 } });
assert.equal(merged.limit.context, 65536, "override wins");
assert.equal(merged.limit.output, 8192, "untouched limit field survives");
assert.equal(merged.tool_call, true, "untouched capability survives");
assert.equal(merged.name, "LocalOnly");
const replaced = mergeOverride(base, { name: "renamed", tool_call: false });
assert.equal(replaced.name, "renamed", "plain fields replace wholesale");
assert.equal(replaced.tool_call, false);
assert.deepEqual(replaced.limit, { context: 32768, output: 8192 }, "limit deep-merged, not erased");

console.log("=== Test 4: applyCuration is pure + tolerates junk options ===");
const models = {
  NSFW: { name: "NSFW" },
  "nsfw-chat": { name: "nsfw-chat" },
  "nvidia/nemotron": { name: "nemotron", limit: { context: 128000, output: 8192 } },
  "ollama/glm-5.3:cloud": { name: "glm", limit: { context: 128000, output: 32768 } },
};
const curated = applyCuration(models, {
  excludeModels: ["NSFW", "nvidia/*"],
  modelOverrides: { "ollama/glm-5.3:cloud": { limit: { output: 65536 } } },
});
assert.deepEqual(Object.keys(curated).sort(), ["nsfw-chat", "ollama/glm-5.3:cloud"]);
assert.equal(curated["ollama/glm-5.3:cloud"].limit.context, 128000);
assert.equal(curated["ollama/glm-5.3:cloud"].limit.output, 65536);
// input record untouched (cache keeps raw inventory)
assert.equal(Object.keys(models).length, 4, "input inventory must not shrink");
assert.equal(models["ollama/glm-5.3:cloud"].limit.output, 32768, "input config must not change");
// junk is dropped, never thrown
const clean = normalizeCuration({
  excludeModels: ["ok", 42, null, "  ", { nope: true }],
  modelOverrides: { good: { name: "g" }, "": { name: "x" }, bad: "not-an-object" },
});
assert.deepEqual(clean.excludeModels, ["ok"]);
assert.deepEqual(Object.keys(clean.modelOverrides), ["good"]);
assert.equal(normalizeCuration(undefined).excludeModels, undefined, "absent list stays undefined (inherit)");
assert.deepEqual(normalizeCuration(undefined).modelOverrides, {});
assert.equal(normalizeCuration("junk").excludeModels, undefined);
assert.deepEqual(normalizeCuration({ excludeModels: [] }).excludeModels, [], "explicit empty list is kept (clear)");

console.log("=== Test 5: mergeCuration (V2 global vs per-provider) ===");
const globalC = normalizeCuration({
  excludeModels: ["NSFW"],
  modelOverrides: { a: { name: "global-a", limit: { context: 1 } }, b: { name: "global-b" } },
});
const entryC = normalizeCuration({
  excludeModels: ["paid/*"],
  modelOverrides: { a: { name: "entry-a" } },
});
const m = mergeCuration(globalC, entryC);
assert.deepEqual(m.excludeModels, ["paid/*"], "entry list replaces global when specified");
assert.equal(m.modelOverrides.a.name, "entry-a", "entry override wins per ID");
assert.equal(m.modelOverrides.b.name, "global-b", "global-only override survives");
const inherit = mergeCuration(globalC, normalizeCuration({}));
assert.deepEqual(inherit.excludeModels, ["NSFW"], "entry without curation inherits global");
assert.equal(inherit.modelOverrides.a.name, "global-a");
const cleared = mergeCuration(globalC, normalizeCuration({ excludeModels: [] }));
assert.deepEqual(cleared.excludeModels, [], "explicit empty entry list clears the global list");

console.log("=== Test 6: cache-on-read pattern (curate twice = curate once) ===");
const once = applyCuration(models, { excludeModels: ["NSFW"] });
const twice = applyCuration(once, { excludeModels: ["NSFW"] });
assert.deepEqual(Object.keys(twice).sort(), Object.keys(once).sort());
console.log("\nAll curation tests passed.");
