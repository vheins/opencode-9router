import type { ModelConfig, RouterModelInfo } from "./types.js";
import { readDiscoveryCache, readStaleDiscoveryCache, writeDiscoveryCache } from "./cache.js";
import { forceComboConfig, isComboModel, mapRouterCapabilities, resolveCapabilitiesBatch } from "./capabilities.js";
import { ensureAPIPath, formatModelName } from "./utils.js";

// ── Model Discovery ─────────────────────────────────────────

/** Log function type shared by the discovery pipeline. */
export type DiscoveryLogger = (
  level: "info" | "warn" | "error" | "debug",
  message: string,
) => Promise<void>;

/**
 * Discover models from a 9Router-compatible API. Use the catalog and per-model
 * lookup to fill gaps in exact route metadata. Results are
 * cached; an expired cache entry is used as fallback when the fetch fails.
 */
export async function discoverModels(
  baseURL: string,
  apiKey: string | undefined,
  cacheEnabled: boolean,
  cacheTTL: number,
  discoveryTimeout: number,
  providerKey: string,
  log: DiscoveryLogger,
): Promise<Record<string, ModelConfig> | null> {
  // ── Cache hit: return fresh cached models ──
  if (cacheEnabled) {
    const cached = readDiscoveryCache(baseURL, cacheTTL, providerKey);
    if (cached) {
      log("info", `[discovery] Cache HIT for ${baseURL} (${Object.keys(cached).length} models)`);
      return cached;
    }
  }
  log("info", `[discovery] Cache MISS for ${baseURL}, fetching with ${discoveryTimeout}ms timeout`);

  const apiURL = ensureAPIPath(baseURL);
  try {
    const headers: Record<string, string> = {};
    if (apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`;
    }
    log("info", `[discovery] Fetching ${apiURL}/models with ${discoveryTimeout}ms timeout`);
    const response = await fetch(`${apiURL}/models`, {
      signal: AbortSignal.timeout(discoveryTimeout),
      headers,
    });
    if (!response.ok) {
      throw new Error(`Fetch not OK: ${response.status} ${response.statusText}`);
    }
    log("info", `[discovery] Fetch OK (${response.status}) for ${baseURL}`);

    const data = (await response.json()) as {
      data?: RouterModelInfo[];
    };
    if (!data.data || !Array.isArray(data.data) || data.data.length === 0) {
      throw new Error(`Empty or invalid response data from ${apiURL}/models`);
    }

    const models = Object.create(null) as Record<string, ModelConfig>;
    const modelIds: string[] = [];
    const comboIds = new Set<string>();
    for (const model of data.data) {
      models[model.id] = { name: formatModelName(model.id) };
      modelIds.push(model.id);
      if (isComboModel(model.id, model.owned_by)) {
        comboIds.add(model.id);
      }
    }

    // Enrich with capabilities
    const capabilities = await resolveCapabilitiesBatch(modelIds, apiURL, apiKey, comboIds);
    for (const model of data.data) {
      // Keep existing combo defaults (including their variants) as fallback.
      // The exact route's declarations still override conflicting fields.
      const fallback = capabilities[model.id] ?? (comboIds.has(model.id) ? forceComboConfig() : {});
      const config = models[model.id];
      Object.assign(config, mapRouterCapabilities(model, fallback));
      config.tool_call ??= true;
      if (model.capabilities?.reasoning === false) delete config.variants;
    }

    // ── Cache write on success ──
    if (cacheEnabled) {
      writeDiscoveryCache(baseURL, models, providerKey);
      log("info", `[discovery] Cached ${Object.keys(models).length} models for ${baseURL}`);
    }

    return models;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await log("warn", `[discovery] Fetch threw for ${apiURL}/models: ${msg}`);
    // ── Stale cache fallback: return expired cache if fetch failed ──
    log("info", `[discovery] Fetch failed for ${baseURL}, trying stale cache fallback`);
    if (cacheEnabled) {
      const stale = readStaleDiscoveryCache(baseURL, providerKey);
      if (stale) {
        log("info", `[discovery] Stale cache fallback for ${baseURL} (${Object.keys(stale).length} models)`);
        return stale;
      }
      log("info", `[discovery] No stale cache for ${baseURL}, returning null`);
    }

    return null;
  }
}
