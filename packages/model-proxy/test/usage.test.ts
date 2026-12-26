import { describe, expect, it } from "vitest";
import { extractUsage, harnessEnv, SseUsageTracker, upstreamsFromEnv } from "../src/index.ts";

const enc = new TextEncoder();

describe("extractUsage", () => {
  it("reads Anthropic, OpenAI chat and OpenAI responses shapes", () => {
    expect(
      extractUsage("anthropic", {
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          cache_creation_input_tokens: 3,
          cache_read_input_tokens: 2,
        },
      }),
    ).toEqual({
      inputTokens: 10,
      outputTokens: 4,
      cacheTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 3,
    });
    expect(extractUsage("openai", { usage: { prompt_tokens: 7, completion_tokens: 2 } })).toEqual({
      inputTokens: 7,
      outputTokens: 2,
      cacheTokens: 0,
    });
    // Ollama / vLLM shape: cached input is inside prompt_tokens, so it moves to cache.
    expect(
      extractUsage("openai", {
        usage: {
          prompt_tokens: 435,
          prompt_tokens_details: { cached_tokens: 434 },
          completion_tokens: 2,
          total_tokens: 437,
        },
      }),
    ).toEqual({ inputTokens: 1, outputTokens: 2, cacheTokens: 434, cacheReadTokens: 434 });
    expect(
      extractUsage("openai", {
        type: "response.completed",
        response: { usage: { input_tokens: 5, output_tokens: 6 } },
      }),
    ).toEqual({ inputTokens: 5, outputTokens: 6, cacheTokens: 0 });
    // Responses shape: cached input is inside input_tokens, so it moves to cache.
    expect(
      extractUsage("openai", {
        type: "response.completed",
        response: {
          usage: {
            input_tokens: 105,
            input_tokens_details: { cached_tokens: 100 },
            output_tokens: 6,
          },
        },
      }),
    ).toEqual({ inputTokens: 5, outputTokens: 6, cacheTokens: 100, cacheReadTokens: 100 });
    expect(
      extractUsage("anthropic", { message: { usage: { input_tokens: 9, output_tokens: 1 } } }),
    ).toEqual({
      inputTokens: 9,
      outputTokens: 1,
      cacheTokens: 0,
    });
  });

  it("returns nothing for bodies without usage, and ignores junk numbers", () => {
    expect(extractUsage("anthropic", { ok: true })).toBeUndefined();
    expect(extractUsage("anthropic", null)).toBeUndefined();
    expect(extractUsage("anthropic", { usage: { input_tokens: -5, output_tokens: "x" } })).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheTokens: 0,
    });
  });
});

describe("SseUsageTracker", () => {
  it("keeps the largest cumulative counts and survives events split across chunks", () => {
    const t = new SseUsageTracker("anthropic");
    const a = `event: message_start\ndata: ${JSON.stringify({ message: { usage: { input_tokens: 12, output_tokens: 1 } } })}\n\n`;
    const b = `event: message_delta\ndata: ${JSON.stringify({ usage: { output_tokens: 30 } })}\n\n`;
    const all = enc.encode(a + b);
    for (let i = 0; i < all.length; i += 7) t.push(all.slice(i, i + 7));
    expect(t.usage).toEqual({ inputTokens: 12, outputTokens: 30, cacheTokens: 0 });
  });

  it("takes the latest OpenAI usage snapshot instead of merging fields", () => {
    // Continuous-usage servers may only split cached tokens out in a later chunk; merging
    // per-field maxima would keep the un-subtracted input and double-count the cache.
    const t = new SseUsageTracker("openai");
    t.push(
      enc.encode(
        `data: ${JSON.stringify({ usage: { prompt_tokens: 435, completion_tokens: 1 } })}\n\n`,
      ),
    );
    t.push(
      enc.encode(
        `data: ${JSON.stringify({
          usage: {
            prompt_tokens: 435,
            prompt_tokens_details: { cached_tokens: 434 },
            completion_tokens: 2,
          },
        })}\n\n`,
      ),
    );
    expect(t.usage).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheTokens: 434,
      cacheReadTokens: 434,
    });
  });

  it("takes the latest usage snapshot for ollama and openai-compatible streams too", () => {
    // extractUsage subtracts cached tokens for these providers as well, so merging
    // per-field maxima would double-count the cache exactly as on OpenAI streams.
    for (const provider of ["ollama", "openai-compatible"] as const) {
      const t = new SseUsageTracker(provider);
      t.push(
        enc.encode(
          `data: ${JSON.stringify({ usage: { prompt_tokens: 435, completion_tokens: 1 } })}\n\n`,
        ),
      );
      t.push(
        enc.encode(
          `data: ${JSON.stringify({
            usage: {
              prompt_tokens: 435,
              prompt_tokens_details: { cached_tokens: 434 },
              completion_tokens: 2,
            },
          })}\n\n`,
        ),
      );
      expect(t.usage).toEqual({
        inputTokens: 1,
        outputTokens: 2,
        cacheTokens: 434,
        cacheReadTokens: 434,
      });
    }
  });

  it("ignores non-JSON data lines and [DONE]", () => {
    const t = new SseUsageTracker("openai");
    t.push(enc.encode(": keep-alive\n\ndata: [DONE]\n\ndata: not json\n\n"));
    expect(t.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheTokens: 0 });
  });
});

describe("env helpers", () => {
  it("reads upstream keys and URLs from the proxy's environment", () => {
    expect(upstreamsFromEnv({})).toEqual({});
    expect(
      upstreamsFromEnv({
        ANTHROPIC_API_KEY: "test-key-a",
        OPENAI_API_KEY: "test-key-o",
        OPENAI_UPSTREAM_URL: "http://127.0.0.1:1",
      }),
    ).toEqual({
      anthropic: { apiKey: "test-key-a", baseUrl: "https://api.anthropic.com" },
      openai: { apiKey: "test-key-o", baseUrl: "http://127.0.0.1:1" },
    });
  });

  it("gives a harness the proxy URL and the run token, nothing else", () => {
    const e = harnessEnv("http://127.0.0.1:55610", "sfrun_x");
    expect(e.anthropic).toEqual({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:55610/anthropic",
      ANTHROPIC_API_KEY: "sfrun_x",
    });
    expect(e.openai).toEqual({
      OPENAI_BASE_URL: "http://127.0.0.1:55610/openai/v1",
      OPENAI_API_KEY: "sfrun_x",
    });
  });
});

const OPENAI_USAGE = { usage: { prompt_tokens: 11, completion_tokens: 5 } };
const OPENAI_EXPECTED = { inputTokens: 11, outputTokens: 5, cacheTokens: 0 };
const ZERO = { inputTokens: 0, outputTokens: 0, cacheTokens: 0 };
const MULTILINE_JSON = [
  'data: {"usage":',
  'data: {"prompt_tokens": 11,',
  'data: "completion_tokens": 5}}',
];

function feed(t: SseUsageTracker, text: string, size = text.length): void {
  const bytes = enc.encode(text);
  for (let i = 0; i < bytes.length; i += size) t.push(bytes.slice(i, i + size));
}

describe("SseUsageTracker SSE framing", () => {
  for (const [name, nl] of [
    ["LF", "\n"],
    ["CRLF", "\r\n"],
    ["CR", "\r"],
  ] as const) {
    it(`reads a multiline data event with ${name} line endings`, () => {
      const text = MULTILINE_JSON.join(nl) + nl + nl;
      for (let size = 1; size <= 5; size++) {
        const t = new SseUsageTracker("openai");
        feed(t, text, size);
        expect(t.usage).toEqual(OPENAI_EXPECTED);
        expect(t.final).toBe(true);
      }
    });

    it(`reads single-line events with ${name} line endings`, () => {
      const t = new SseUsageTracker("openai");
      const event = `data: ${JSON.stringify(OPENAI_USAGE)}${nl}${nl}`;
      feed(t, `${event}data: [DONE]${nl}${nl}`, 1);
      expect(t.usage).toEqual(OPENAI_EXPECTED);
    });
  }

  it("treats CRLF split across chunks as one line break", () => {
    const t = new SseUsageTracker("openai");
    t.push(enc.encode(`${MULTILINE_JSON[0]}\r`));
    t.push(enc.encode(`\n${MULTILINE_JSON[1]}\r`));
    t.push(enc.encode(`\n${MULTILINE_JSON[2]}\r`));
    t.push(enc.encode("\n"));
    expect(t.usage).toEqual(ZERO);
    t.push(enc.encode("\r"));
    t.push(enc.encode("\n"));
    expect(t.usage).toEqual(OPENAI_EXPECTED);
  });

  it("treats CR followed by CR in the next chunk as a line end and a blank line", () => {
    const t = new SseUsageTracker("openai");
    t.push(enc.encode(`${MULTILINE_JSON.join("\r")}\r`));
    expect(t.usage).toEqual(ZERO);
    t.push(enc.encode("\r"));
    expect(t.usage).toEqual(OPENAI_EXPECTED);
  });

  it("starts a new line when a chunk ending in CR is followed by a non-LF character", () => {
    const t = new SseUsageTracker("openai");
    t.push(enc.encode(": ping\r"));
    t.push(enc.encode(`${MULTILINE_JSON[0]}\r`));
    t.push(enc.encode(`${MULTILINE_JSON[1]}\r`));
    t.push(enc.encode(`${MULTILINE_JSON[2]}\r\r`));
    expect(t.usage).toEqual(OPENAI_EXPECTED);
  });

  it("strips only one leading space after data: and accepts bare data lines", () => {
    const t = new SseUsageTracker("openai");
    feed(
      t,
      'data:  {"usage":\ndata\ndata:  {"prompt_tokens": 11,\ndata:"completion_tokens": 5}}\n\n',
    );
    expect(t.usage).toEqual(OPENAI_EXPECTED);

    const spaced = new SseUsageTracker("openai");
    feed(spaced, `data: \ndata: ${JSON.stringify(OPENAI_USAGE)}\n\n`);
    expect(spaced.usage).toEqual(OPENAI_EXPECTED);
  });

  it("keeps buffered data across other fields and comments", () => {
    const t = new SseUsageTracker("openai");
    feed(
      t,
      'data: {"usage":\nevent: message\nid: 7\n: keep-alive\nretry: 100\ndata: {"prompt_tokens": 11,\ndata: "completion_tokens": 5}}\n\n',
    );
    expect(t.usage).toEqual(OPENAI_EXPECTED);
  });

  it("ignores blank lines, [DONE] and non-JSON events without losing later usage", () => {
    const t = new SseUsageTracker("openai");
    feed(t, "\n\r\n\rdata:\n\ndata: [DONE]\n\ndata: not json\ndata: still not\n\nevent: ping\n\n");
    expect(t.usage).toEqual(ZERO);
    feed(t, `data: ${JSON.stringify(OPENAI_USAGE)}\n\n`);
    expect(t.usage).toEqual(OPENAI_EXPECTED);
  });

  it("still reads a single-line data event before its blank line arrives", () => {
    const t = new SseUsageTracker("openai");
    feed(t, `data: ${JSON.stringify(OPENAI_USAGE)}\n`);
    expect(t.usage).toEqual(OPENAI_EXPECTED);
  });

  it("flushes a trailing multiline event without a blank line on end, once", () => {
    const t = new SseUsageTracker("openai");
    feed(t, MULTILINE_JSON.join("\n"));
    expect(t.usage).toEqual(ZERO);
    t.end();
    expect(t.usage).toEqual(OPENAI_EXPECTED);
    t.end();
    t.push(enc.encode(`data: ${JSON.stringify({ usage: { prompt_tokens: 1 } })}\n\n`));
    expect(t.usage).toEqual(OPENAI_EXPECTED);
  });

  it("flushes a trailing single-line event terminated by CR on end", () => {
    const t = new SseUsageTracker("anthropic");
    const delta = { type: "message_delta", usage: { output_tokens: 9 } };
    feed(t, `event: message_delta\rdata: ${JSON.stringify(delta)}\r`);
    t.end();
    expect(t.usage).toEqual({ inputTokens: 0, outputTokens: 9, cacheTokens: 0 });
    expect(t.final).toBe(true);
  });

  it("flushes a trailing unterminated data line on end", () => {
    const t = new SseUsageTracker("openai");
    feed(t, `data: ${JSON.stringify(OPENAI_USAGE)}`);
    expect(t.usage).toEqual(ZERO);
    t.end();
    expect(t.usage).toEqual(OPENAI_EXPECTED);
  });

  it("handles multibyte UTF-8 characters split across chunks", () => {
    const t = new SseUsageTracker("openai");
    const text =
      'data: {"text": "héllo ✓",\ndata: "usage": {"prompt_tokens": 11, "completion_tokens": 5}}\n\n';
    feed(t, text, 1);
    expect(t.usage).toEqual(OPENAI_EXPECTED);
  });

  it("reads a valid usage event larger than 1 MiB", () => {
    const t = new SseUsageTracker("openai");
    const big = { text: "x".repeat(1_100_000), usage: { prompt_tokens: 11, completion_tokens: 5 } };
    feed(t, `data: ${JSON.stringify(big)}\n\n`, 65_536);
    expect(t.usage).toEqual(OPENAI_EXPECTED);
    expect(t.final).toBe(true);
  });

  it("replaces an earlier snapshot with a later multiline usage event larger than 1 MiB", () => {
    const t = new SseUsageTracker("openai");
    feed(t, `data: ${JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`);
    feed(
      t,
      `data: {"text": "${"y".repeat(1_100_000)}",\ndata: "usage": {"prompt_tokens": 11, "completion_tokens": 5}}\n\n`,
      65_536,
    );
    expect(t.usage).toEqual(OPENAI_EXPECTED);
    expect(t.final).toBe(true);
  });
});
