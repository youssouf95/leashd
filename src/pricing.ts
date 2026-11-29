import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ledgerHome } from "./files.js";
import { UsageEvent } from "./schema.js";

// Prices are USD per token. Source of truth is the public LiteLLM price table, cached
// locally for 7 days. If it can't be fetched we fall back to a small bundled table.
// Costs are API-list-price equivalents: on a flat subscription (Claude Max, ChatGPT Plus)
// they show what the same work would cost on the API, not what you were billed.

export const PRICE_URL =
  process.env.AGENT_LEDGER_PRICE_URL ||
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
}

const M = 1e-6;
const FALLBACK: Record<string, Price> = {
  "claude-opus-5-5": { input: 4 * M, output: 20 * M, cacheRead: 0.2 * M, cacheWrite: 5 * M },
  "claude-opus-5": { input: 5 * M, output: 25 * M, cacheRead: 0.5 * M, cacheWrite: 6.25 * M },
  "claude-opus-4": { input: 5 * M, output: 25 * M, cacheRead: 0.5 * M, cacheWrite: 6.25 * M },
  "claude-sonnet-5-5": { input: 2 * M, output: 10 * M, cacheRead: 0.1 * M, cacheWrite: 2.5 * M },
  "claude-sonnet-5": { input: 2 * M, output: 10 * M, cacheRead: 0.2 * M, cacheWrite: 2.5 * M },
  "claude-sonnet-4": { input: 3 * M, output: 15 * M, cacheRead: 0.3 * M, cacheWrite: 3.75 * M },
  "claude-haiku-4": { input: 1 * M, output: 5 * M, cacheRead: 0.1 * M, cacheWrite: 1.25 * M },
  "gpt-5.6": { input: 4 * M, output: 20 * M, cacheRead: 0.4 * M, cacheWrite: 5 * M },
  "gpt-5.5": { input: 5 * M, output: 30 * M, cacheRead: 0.5 * M, cacheWrite: 0 },
  "gpt-5.4": { input: 2.5 * M, output: 15 * M, cacheRead: 0.25 * M, cacheWrite: 0 },
  "gpt-5.3-codex": { input: 1.75 * M, output: 14 * M, cacheRead: 0.175 * M, cacheWrite: 0 },
  "gpt-5.2": { input: 1.75 * M, output: 14 * M, cacheRead: 0.175 * M, cacheWrite: 0 },
  "gpt-5": { input: 1.25 * M, output: 10 * M, cacheRead: 0.125 * M, cacheWrite: 0 },
};

export class PriceBook {
  private table: Record<string, Price>;
  private cache = new Map<string, Price | null>();
  readonly source: string;

  constructor(table: Record<string, Price>, source: string) {
    this.table = table;
    this.source = source;
  }

  lookup(model: string): Price | null {
    if (this.cache.has(model)) return this.cache.get(model)!;
    const found = this.resolve(model);
    this.cache.set(model, found);
    return found;
  }

  private resolve(model: string): Price | null {
    const m = model.toLowerCase().replace(/^(anthropic|openai)\//, "").replace(/\[.*\]$/, "");
    if (this.table[m]) return this.table[m];
    const noDate = m.replace(/-\d{8}$/, "").replace(/-\d{4}-\d{2}-\d{2}$/, "");
    if (this.table[noDate]) return this.table[noDate];
    // Longest known key that is a prefix of the model name (e.g. "gpt-5" for "gpt-5-codex-xyz").
    let best: string | null = null;
    for (const k of Object.keys(this.table)) {
      if (noDate.startsWith(k) && (!best || k.length > best.length)) best = k;
    }
    return best ? this.table[best] : null;
  }

  cost(u: UsageEvent): number | null {
    const p = this.lookup(u.model);
    if (!p) return null;
    const w1h = Math.min(u.cacheWrite1hTokens ?? 0, u.cacheWriteTokens);
    const w5m = u.cacheWriteTokens - w1h;
    // 1-hour cache writes are billed at 2x input on Anthropic's API.
    const rate1h = p.cacheWrite1h ?? p.input * 2;
    return (
      u.inputTokens * p.input +
      u.outputTokens * p.output +
      u.cacheReadTokens * p.cacheRead +
      w5m * p.cacheWrite +
      w1h * rate1h
    );
  }
}

function fromLiteLLM(raw: any): Record<string, Price> {
  const out: Record<string, Price> = {};
  for (const [k, v] of Object.entries<any>(raw)) {
    if (!v || typeof v.input_cost_per_token !== "number" || typeof v.output_cost_per_token !== "number") continue;
    const key = k.toLowerCase();
    out[key] = {
      input: v.input_cost_per_token,
      output: v.output_cost_per_token,
      cacheRead: v.cache_read_input_token_cost ?? v.input_cost_per_token * 0.1,
      cacheWrite: v.cache_creation_input_token_cost ?? 0,
      cacheWrite1h: v.cache_creation_input_token_cost_above_1hr ?? undefined,
    };
  }
  return out;
}

const CACHE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

/**
 * Load prices. `allowNetwork=false` is used inside hooks, where latency matters:
 * it uses the cached table (any age) or the bundled fallback.
 */
export async function loadPrices(allowNetwork = true): Promise<PriceBook> {
  const dir = ledgerHome();
  const file = join(dir, "prices.json");
  const cacheFresh = existsSync(file) && Date.now() - statSync(file).mtimeMs < CACHE_MAX_AGE_MS;

  if (existsSync(file) && (cacheFresh || !allowNetwork)) {
    try {
      return new PriceBook({ ...FALLBACK, ...fromLiteLLM(JSON.parse(readFileSync(file, "utf8"))) }, "litellm (cached)");
    } catch {
      /* fall through */
    }
  }
  if (allowNetwork && process.env.AGENT_LEDGER_OFFLINE !== "1") {
    try {
      const res = await fetch(PRICE_URL, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const text = await res.text();
        const parsed = JSON.parse(text);
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, text);
        return new PriceBook({ ...FALLBACK, ...fromLiteLLM(parsed) }, "litellm");
      }
    } catch {
      /* offline: fall back */
    }
  }
  return new PriceBook(FALLBACK, "bundled fallback");
}
