import type { ModelConfig, ModelLimits } from "./types.js";

// ── Model Curation ─────────────────────────────────────────
//
// Optional per-provider filters applied to discovered models:
//   - `excludeModels`: glob patterns (`*` wildcard, case-insensitive) matched
//     against the OpenCode model ID (the discovered id). Excluded models are
//     dropped before the provider publishes its inventory.
//   - `modelOverrides`: exact model-ID keys whose fields are merged over the
//     discovered config. `limit` merges per-field so a one-field override does
//     not erase the discovered context/output pair.
//
// Curation is applied to EVERY return path of discovery (fresh fetch and cache
// hit alike), while the cache stores the raw discovered inventory. Changing
// these options therefore takes effect on the next load - no cache expiry
// wait, no manual cache clear.

/** Curation options accepted from plugin/provider options. */
export interface CurationOptions {
  excludeModels?: string[];
  modelOverrides?: Record<string, ModelConfig>;
}

/** Regex metacharacters escaped for glob compilation. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compile a glob (`*` = any run of characters) into an anchored, case-insensitive
 * RegExp. A pattern without `*` matches that exact ID only, so "NSFW" cannot
 * accidentally drop "nsfw-chat".
 */
export function globToRegExp(pattern: string): RegExp {
  const source = pattern
    .split("*")
    .map(escapeRegExp)
    .join(".*");
  return new RegExp(`^${source}$`, "i");
}

/** Coerce an unknown options value into a clean string array. */
function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

/**
 * Normalize curation options coming from untyped config. Invalid entries are
 * dropped rather than throwing: a bad option should never block discovery.
 * An absent `excludeModels` stays undefined so mergeCuration can inherit the
 * global list; an explicit `[]` is kept so one entry can clear the global list.
 */
export function normalizeCuration(value: unknown): CurationOptions {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const out: CurationOptions = { modelOverrides: {} };
  const modelOverrides: Record<string, ModelConfig> = out.modelOverrides ?? {};
  if (Array.isArray(raw.excludeModels)) {
    out.excludeModels = toStringArray(raw.excludeModels);
  }
  if (typeof raw.modelOverrides === "object" && raw.modelOverrides !== null) {
    for (const [id, override] of Object.entries(raw.modelOverrides as Record<string, unknown>)) {
      if (typeof id === "string" && id.trim() && typeof override === "object" && override !== null && !Array.isArray(override)) {
        modelOverrides[id] = override as ModelConfig;
      }
    }
  }
  out.modelOverrides = modelOverrides;
  return out;
}

/** True when the model ID matches any exclude glob. */
export function isExcluded(id: string, excludeModels: readonly string[]): boolean {
  return excludeModels.some((pattern) => {
    try {
      return globToRegExp(pattern).test(id);
    } catch {
      // A pattern that cannot compile falls back to exact, case-insensitive
      // equality - never a silent "matches everything".
      return id.toLowerCase() === pattern.toLowerCase();
    }
  });
}

/** Merge one override onto one discovered config, deep-merging `limit` only. */
export function mergeOverride(base: ModelConfig, override: Partial<ModelConfig>): ModelConfig {
  const merged: ModelConfig = { ...base, ...override };
  if (base.limit || override.limit) {
    merged.limit = { ...(base.limit ?? {}), ...((override.limit ?? {}) as ModelLimits) };
  }
  return merged;
}

/**
 * Merge per-provider curation over global curation. An entry's `excludeModels`
 * replaces the global list when specified; `modelOverrides` merge per model ID
 * with the entry winning. Used by the V2 path, which resolves global plugin
 * options and `providers[]` entries.
 */
export function mergeCuration(global: CurationOptions, local: CurationOptions): CurationOptions {
  return {
    excludeModels: local.excludeModels ?? global.excludeModels,
    modelOverrides: { ...global.modelOverrides, ...local.modelOverrides },
  };
}

/**
 * Return a new inventory with exclusions removed and overrides applied.
 * The input is never mutated: discovery caches the raw inventory and curates
 * on every read, so the caller may reuse the source record.
 */
export function applyCuration(
  models: Record<string, ModelConfig>,
  options: CurationOptions = {},
): Record<string, ModelConfig> {
  const excludeModels = options.excludeModels ?? [];
  const overrides = options.modelOverrides ?? {};
  const out: Record<string, ModelConfig> = Object.create(null);
  for (const [id, config] of Object.entries(models)) {
    if (isExcluded(id, excludeModels)) continue;
    const override = overrides[id];
    out[id] = override ? mergeOverride(config, override) : config;
  }
  return out;
}
