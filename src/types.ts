// ── Shared Types ───────────────────────────────────────────

/**
 * Optional token limit values carried by 9Router responses and the models.dev
 * catalog. Number and string forms are both possible (values arrive via JSON).
 */
export type TokenLimitValue = number | string;

/**
 * Token limits OpenCode receives per model. OpenCode computes the context-usage
 * percentage shown in the UI from `context`; without it, usage always shows 0%.
 * Both fields are optional because a provider may only report one of them.
 */
export type ModelLimits = {
  context?: number;
  output?: number;
};

/** OpenCode model config fragment generated per discovered model. */
export type ModelModality = "text" | "audio" | "image" | "video" | "pdf";

export type ModelConfig = {
  name: string;
  attachment?: boolean;
  reasoning?: boolean;
  temperature?: boolean;
  tool_call?: boolean;
  modalities?: {
    input: ModelModality[];
    output: ModelModality[];
  };
  interleaved?: true | { field: "reasoning" | "reasoning_content" | "reasoning_details" };
  limit?: ModelLimits;
  variants?: Record<string, Record<string, unknown>>;
  search?: boolean;
  context_length?: number;
  max_completion_tokens?: number;
};

/**
 * Model metadata returned by `/models` and `/models/info`. Capability
 * flags live under `capabilities`; token limits appear both nested there and
 * as top-level `context_length` / `max_completion_tokens` on bulk responses.
 */
export interface RouterModelInfo {
  id: string;
  owned_by?: string;
  capabilities?: {
    vision?: boolean;
    audioInput?: boolean;
    videoInput?: boolean;
    pdf?: boolean;
    audioOutput?: boolean;
    imageOutput?: boolean;
    tools?: boolean;
    reasoning?: boolean;
    search?: boolean;
    contextWindow?: TokenLimitValue;
    maxOutput?: TokenLimitValue;
  };
  context_length?: TokenLimitValue;
  max_completion_tokens?: TokenLimitValue;
  input_modalities?: string[];
  output_modalities?: string[];
  modalities?: { input?: string[]; output?: string[] };
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
}

/**
 * Single entry of the models.dev capability catalog. Shape mirrors a subset
 * of RouterModelInfo plus catalog-specific fields (`attachment`, modalities).
 */
export interface ModelsDevEntry {
  id: string;
  attachment?: boolean;
  reasoning?: boolean;
  tool_call?: boolean;
  capabilities?: RouterModelInfo["capabilities"];
  modalities?: { input?: string[]; output?: string[] };
  limit?: ModelLimits;
  [key: string]: unknown;
}
