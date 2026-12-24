import { isLocalProvider, type Provider, type Usage } from "./types.ts";

export const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheTokens: 0 };

export function totalTokens(u: Usage): number {
  return u.inputTokens + u.outputTokens + u.cacheTokens;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

/**
 * Reads a `usage` object from a response body or an SSE event. Returns undefined when the
 * value carries none. Field names follow the vendors' docs:
 * - Anthropic: `usage.{input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens}`,
 *   in `message_start.message.usage` and `message_delta.usage` (cumulative) when streaming.
 * - OpenAI chat completions: `usage.{prompt_tokens, completion_tokens}`, with cached input in
 *   `usage.prompt_tokens_details.cached_tokens` (also sent by Ollama and vLLM).
 * - OpenAI responses: `usage.{input_tokens, output_tokens}` inside `response.completed`, with
 *   cached input in `usage.input_tokens_details.cached_tokens`.
 * - Gemini: `usageMetadata.{promptTokenCount, cachedContentTokenCount, candidatesTokenCount,
 *   toolUsePromptTokenCount, thoughtsTokenCount}`. See `geminiUsage`.
 */
export function extractUsage(provider: Provider, value: unknown): Usage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const obj = value as Record<string, unknown>;
  if (provider === "gemini") return geminiUsage(pickObject(obj.usageMetadata));
  const candidate =
    pickObject(obj.usage) ??
    pickObject((obj.message as Record<string, unknown> | undefined)?.usage) ??
    pickObject((obj.response as Record<string, unknown> | undefined)?.usage);
  if (!candidate) return undefined;
  const promptDetails = pickObject(candidate.prompt_tokens_details);
  const inputDetails = pickObject(candidate.input_tokens_details);
  const cacheReadTokens =
    num(candidate.cache_read_input_tokens) ||
    num(promptDetails?.cached_tokens) ||
    num(inputDetails?.cached_tokens);
  const cacheWriteTokens = num(candidate.cache_creation_input_tokens);
  // OpenAI-style counts include cached input inside prompt/input tokens; Anthropic's do not.
  // Normalize to the Anthropic shape (input excludes cache) so totals never double-count.
  const openAiCached = num(promptDetails?.cached_tokens) || num(inputDetails?.cached_tokens);
  const rawInput = num(candidate.input_tokens) || num(candidate.prompt_tokens);
  return {
    inputTokens: openAiCached > 0 ? Math.max(0, rawInput - openAiCached) : rawInput,
    outputTokens: num(candidate.output_tokens) || num(candidate.completion_tokens),
    cacheTokens: cacheWriteTokens + cacheReadTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
  };
}

function pickObject(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
}

/**
 * Gemini's `usageMetadata`, mapped onto `Usage` without charging a token twice.
 *
 * The vendor documents `promptTokenCount` as "the total effective prompt size meaning this
 * includes the number of tokens in the cached content", so the cached part is subtracted out of
 * the input and reported as cache-read instead: `totalTokens` adds `cacheTokens` back, and
 * `usageCostUsd` bills it at the cache-read rate. `totalTokenCount` is documented as
 * "prompt + tool-use prompt + thoughts + response candidates", which is why the tool-use prompt
 * counts as input and a thinking model's thoughts count as output. There is no cache-write
 * figure here: a Gemini context cache is created by a separate request.
 */
function geminiUsage(meta: Record<string, unknown> | undefined): Usage | undefined {
  if (!meta) return undefined;
  const prompt = num(meta.promptTokenCount);
  // Never more than the prompt it is part of, so the subtraction below cannot go negative.
  const cacheReadTokens = Math.min(num(meta.cachedContentTokenCount), prompt);
  return {
    inputTokens: prompt - cacheReadTokens + num(meta.toolUsePromptTokenCount),
    outputTokens: num(meta.candidatesTokenCount) + num(meta.thoughtsTokenCount),
    cacheTokens: cacheReadTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
  };
}

/**
 * Whether a streamed Gemini chunk is the one that stops the response. A candidate's
 * `finishReason` is documented as empty until "the model stopped generating tokens", except for
 * `CONTINUATION`, which means it stopped at a per-request token limit with the response "not yet
 * complete". Anything else is treated as the end.
 */
function geminiFinished(event: unknown): boolean {
  const candidates = (event as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates)) return false;
  return candidates.some((c) => {
    const reason = pickObject(c)?.finishReason;
    return typeof reason === "string" && reason !== "" && reason !== "CONTINUATION";
  });
}

/** Vendors report cumulative counts, so the largest value seen for each field is the total. */
export function mergeUsage(a: Usage, b: Usage): Usage {
  const cacheReadTokens = Math.max(a.cacheReadTokens ?? 0, b.cacheReadTokens ?? 0);
  const cacheWriteTokens = Math.max(a.cacheWriteTokens ?? 0, b.cacheWriteTokens ?? 0);
  return {
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    cacheTokens: Math.max(a.cacheTokens, b.cacheTokens),
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
  };
}

const MAX_SSE_EVENT_CHARS = 1_048_576;

/** Watches SSE bytes as they pass and keeps the running usage. It never changes the bytes. */
export class SseUsageTracker {
  usage: Usage = ZERO_USAGE;
  /**
   * True once the provider's closing usage report has passed: Anthropic's `message_delta`
   * (`message_start` only carries the input count and a placeholder for output), or any usage
   * object from OpenAI, which reports once at the end. Until then `usage` is a lower bound.
   *
   * Gemini publishes no guarantee about which streamed chunks carry `usageMetadata`, so a chunk
   * counts as closing only when it also carries a finish reason. Where it never does, the figure
   * stays a lower bound and the caller charges the request's reservation instead, which can
   * overcharge but never undercharges.
   */
  final = false;
  #provider: Provider;
  #decoder = new TextDecoder();
  #line = "";
  #afterCr = false;
  #dataLines: string[] = [];
  #lineHasContent = false;
  #dataLength = 0;
  #oversized = false;
  #ended = false;

  constructor(provider: Provider) {
    this.#provider = provider;
  }

  push(chunk: Uint8Array): void {
    if (this.#ended) return;
    this.#scan(this.#decoder.decode(chunk, { stream: true }));
  }

  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#scan(this.#decoder.decode());
    if (!this.#afterCr && this.#lineHasContent) this.#endLine();
    this.#afterCr = false;
    if (!this.#oversized) this.#dispatchEvent();
  }

  #scan(text: string): void {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i] as string;
      if (this.#afterCr) {
        this.#afterCr = false;
        if (ch === "\n") continue;
      }
      if (ch === "\n" || ch === "\r") {
        this.#endLine();
        this.#afterCr = ch === "\r";
      } else {
        this.#lineHasContent = true;
        if (this.#oversized) continue;
        this.#line += ch;
        if (this.#line.length + this.#dataLength > MAX_SSE_EVENT_CHARS) this.#discardEvent();
      }
    }
  }

  #endLine(): void {
    const line = this.#line;
    const hadContent = this.#lineHasContent;
    this.#line = "";
    this.#lineHasContent = false;
    if (!hadContent) {
      if (this.#oversized) this.#oversized = false;
      else this.#dispatchEvent();
      return;
    }
    if (this.#oversized || line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== "data") return;
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    this.#dataLength += value.length + 1;
    if (this.#dataLength > MAX_SSE_EVENT_CHARS) {
      this.#discardEvent();
      return;
    }
    this.#dataLines.push(value);
    this.#readData(value);
  }

  #dispatchEvent(): void {
    const lines = this.#dataLines;
    this.#dataLines = [];
    this.#dataLength = 0;
    if (lines.length > 1) this.#readData(lines.join("\n"));
  }

  #discardEvent(): void {
    this.#oversized = true;
    this.#line = "";
    this.#dataLines = [];
    this.#dataLength = 0;
  }

  #readData(data: string): void {
    data = data.trim();
    if (data === "" || data === "[DONE]") return;
    try {
      const event: unknown = JSON.parse(data);
      const u = extractUsage(this.#provider, event);
      if (!u) return;
      // OpenAI-style reports (OpenAI and the local OpenAI-compatible providers) are
      // authoritative snapshots, not cumulative fields to merge: a later chunk may be the
      // first to split cached tokens out of the input count, and per-field max would keep
      // the earlier un-subtracted input and add the cache on top. Anthropic (and Gemini)
      // reports are cumulative, so they keep merging.
      this.usage =
        this.#provider === "openai" || isLocalProvider(this.#provider)
          ? u
          : mergeUsage(this.usage, u);
      const type = (event as { type?: unknown }).type;
      if (this.#provider === "gemini") {
        if (geminiFinished(event)) this.final = true;
      } else if (this.#provider !== "anthropic" || type === "message_delta") {
        this.final = true;
      }
    } catch {
      // Not JSON: ignore. The bytes still reach the client unchanged.
    }
  }
}
