import { compact, localDay, table, usd, num, dim, bold } from "./format.js";
import { PriceBook } from "./pricing.js";
import { Ledger, UsageEvent, totalTokens } from "./schema.js";

export type GroupBy = "day" | "model" | "project" | "session" | "agent";

export interface Row {
  key: string;
  agents: Set<string>;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
  unpriced: number;
  first: number;
  last: number;
}

function keyOf(u: UsageEvent, by: GroupBy): string {
  switch (by) {
    case "day":
      return localDay(u.timestamp);
    case "model":
      return u.model;
    case "project":
      return u.project || "(unknown)";
    case "session":
      return `${u.agent}:${u.sessionId}`;
    case "agent":
      return u.agent;
  }
}

export function aggregate(usage: UsageEvent[], by: GroupBy, prices: PriceBook): Row[] {
  const rows = new Map<string, Row>();
  for (const u of usage) {
    const k = keyOf(u, by);
    let r = rows.get(k);
    if (!r) {
      r = { key: k, agents: new Set(), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0, unpriced: 0, first: u.timestamp, last: u.timestamp };
      rows.set(k, r);
    }
    r.agents.add(u.agent);
    r.input += u.inputTokens;
    r.output += u.outputTokens;
    r.cacheRead += u.cacheReadTokens;
    r.cacheWrite += u.cacheWriteTokens;
    r.total += totalTokens(u);
    const c = prices.cost(u);
    if (c == null) r.unpriced += totalTokens(u);
    else r.cost += c;
    r.first = Math.min(r.first, u.timestamp);
    r.last = Math.max(r.last, u.timestamp);
  }
  const list = [...rows.values()];
  if (by === "day") list.sort((a, b) => a.key.localeCompare(b.key));
  else list.sort((a, b) => b.cost - a.cost);
  return list;
}

export function totalCost(usage: UsageEvent[], prices: PriceBook): number {
  let s = 0;
  for (const u of usage) s += prices.cost(u) ?? 0;
  return s;
}

export function renderUsage(ledger: Ledger, by: GroupBy, prices: PriceBook): string {
  const rows = aggregate(ledger.usage, by, prices);
  if (rows.length === 0) return "No agent usage found for this period.";
  const shortKey = (k: string) => (by === "session" ? k.slice(0, 24) : k.length > 48 ? "…" + k.slice(-47) : k);
  const body = rows.map((r) => [
    shortKey(r.key),
    [...r.agents].join(","),
    compact(r.input),
    compact(r.output),
    compact(r.cacheRead),
    compact(r.cacheWrite),
    compact(r.total),
    usd(r.cost) + (r.unpriced > 0 ? "*" : ""),
  ]);
  const t = rows.reduce(
    (a, r) => ({ input: a.input + r.input, output: a.output + r.output, cr: a.cr + r.cacheRead, cw: a.cw + r.cacheWrite, total: a.total + r.total, cost: a.cost + r.cost, unpriced: a.unpriced + r.unpriced }),
    { input: 0, output: 0, cr: 0, cw: 0, total: 0, cost: 0, unpriced: 0 },
  );
  body.push([bold("Total"), "", compact(t.input), compact(t.output), compact(t.cr), compact(t.cw), bold(compact(t.total)), bold(usd(t.cost))]);
  let headers = [by[0].toUpperCase() + by.slice(1), "Agent", "Input", "Output", "Cache read", "Cache write", "Total", "API-equiv cost"];
  let right = [2, 3, 4, 5, 6, 7];
  if (by === "agent") {
    // The key already is the agent, so drop the separate Agent column.
    headers = headers.filter((_, i) => i !== 1);
    for (const row of body) row.splice(1, 1);
    right = right.map((i) => i - 1);
  }
  const out = [table(headers, body, right)];
  if (t.unpriced > 0) out.push(dim(`* ${num(t.unpriced)} tokens from models with no known price are not costed.`));
  out.push(dim(`Prices: ${prices.source}. Cost is the API list-price equivalent, not your subscription bill.`));
  return out.join("\n");
}

export function renderActions(ledger: Ledger, limit = 15): string {
  if (ledger.actions.length === 0) return "No agent actions found for this period.";
  const byTool = new Map<string, { agent: Set<string>; n: number }>();
  for (const a of ledger.actions) {
    const r = byTool.get(a.tool) ?? { agent: new Set(), n: 0 };
    r.agent.add(a.agent);
    r.n++;
    byTool.set(a.tool, r);
  }
  const rows = [...byTool.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, limit);
  return table(["Tool", "Agent", "Calls"], rows.map(([t, r]) => [t, [...r.agent].join(","), num(r.n)]), [2]);
}

export function toCsv(rows: Row[], by: GroupBy): string {
  const head = [by, "agents", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "total_tokens", "api_equiv_cost_usd"];
  const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const lines = rows.map((r) => [esc(r.key), esc([...r.agents].join("|")), r.input, r.output, r.cacheRead, r.cacheWrite, r.total, r.cost.toFixed(4)].join(","));
  return [head.join(","), ...lines].join("\n");
}
