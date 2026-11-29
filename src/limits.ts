import { bar, bold, dim, duration, localTime, usd, yellow, red, green } from "./format.js";
import { PriceBook } from "./pricing.js";
import { Ledger, RateLimitSnapshot, UsageEvent } from "./schema.js";

const HOUR = 3600_000;
const BLOCK_MS = 5 * HOUR;

// ---------- Codex: the vendor reports used_percent, so we forecast from it directly ----------

export interface WindowForecast {
  agent: string;
  windowMinutes: number;
  usedPercent: number;
  resetsAt?: number;
  /** Percent per hour, measured from snapshots in the current window. */
  ratePerHour: number | null;
  /** When 100% is reached at the current rate, if before reset. */
  hitsLimitAt: number | null;
  plan?: string;
  asOf: number;
}

export function forecastWindows(limits: RateLimitSnapshot[], now = Date.now()): WindowForecast[] {
  const byWindow = new Map<string, RateLimitSnapshot[]>();
  for (const s of limits) {
    const k = `${s.agent}:${s.windowMinutes}`;
    (byWindow.get(k) ?? byWindow.set(k, []).get(k)!).push(s);
  }
  const out: WindowForecast[] = [];
  for (const snaps of byWindow.values()) {
    snaps.sort((a, b) => a.timestamp - b.timestamp);
    const last = snaps[snaps.length - 1];
    // Snapshot is stale if its window already reset.
    if (last.resetsAt && last.resetsAt < now) continue;
    // Snapshots belonging to the same window share (roughly) the same reset time.
    const same = snaps.filter((s) => !last.resetsAt || !s.resetsAt || Math.abs(s.resetsAt - last.resetsAt) < 10 * 60_000);
    let rate: number | null = null;
    const first = same[0];
    const dtH = (last.timestamp - first.timestamp) / HOUR;
    if (same.length >= 2 && dtH > 0.05 && last.usedPercent > first.usedPercent) {
      rate = (last.usedPercent - first.usedPercent) / dtH;
    }
    let hits: number | null = null;
    if (rate && rate > 0) {
      const t = last.timestamp + ((100 - last.usedPercent) / rate) * HOUR;
      if (!last.resetsAt || t < last.resetsAt) hits = t;
    }
    out.push({ agent: last.agent, windowMinutes: last.windowMinutes, usedPercent: last.usedPercent, resetsAt: last.resetsAt, ratePerHour: rate, hitsLimitAt: hits, plan: last.plan, asOf: last.timestamp });
  }
  return out.sort((a, b) => a.windowMinutes - b.windowMinutes);
}

// ---------- Claude Code: no percent in the logs, so we rebuild 5-hour blocks ----------

export interface Block {
  start: number;
  end: number;
  lastActivity: number;
  cost: number;
  tokens: number;
  events: number;
}

/** Group Claude usage into 5-hour windows that start at the hour of the first message. */
export function claudeBlocks(usage: UsageEvent[], prices: PriceBook): Block[] {
  const events = usage.filter((u) => u.agent === "claude-code").sort((a, b) => a.timestamp - b.timestamp);
  const blocks: Block[] = [];
  let cur: Block | null = null;
  for (const u of events) {
    if (!cur || u.timestamp >= cur.end) {
      const start = Math.floor(u.timestamp / HOUR) * HOUR;
      cur = { start, end: start + BLOCK_MS, lastActivity: u.timestamp, cost: 0, tokens: 0, events: 0 };
      blocks.push(cur);
    }
    cur.cost += prices.cost(u) ?? 0;
    cur.tokens += u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
    cur.events++;
    cur.lastActivity = u.timestamp;
  }
  return blocks;
}

export interface ClaudeForecast {
  active: Block | null;
  /** Reference ceiling in API-equivalent USD per block: configured, or your busiest past block. */
  ceiling: number | null;
  ceilingSource: "configured" | "busiest past block" | "none";
  costPerHour: number | null;
  hitsCeilingAt: number | null;
  last7dCost: number;
}

export function forecastClaude(usage: UsageEvent[], prices: PriceBook, configuredCeiling: number | null, now = Date.now()): ClaudeForecast {
  const blocks = claudeBlocks(usage, prices);
  const active = blocks.find((b) => b.start <= now && now < b.end) ?? null;
  const past = blocks.filter((b) => b !== active);
  let ceiling: number | null = configuredCeiling;
  let ceilingSource: ClaudeForecast["ceilingSource"] = configuredCeiling ? "configured" : "none";
  if (!ceiling && past.length > 0) {
    ceiling = Math.max(...past.map((b) => b.cost));
    ceilingSource = "busiest past block";
  }
  let costPerHour: number | null = null;
  let hits: number | null = null;
  if (active) {
    const elapsedH = Math.max((now - active.start) / HOUR, 0.25);
    costPerHour = active.cost / elapsedH;
    if (ceiling && costPerHour > 0 && active.cost < ceiling) {
      const t = now + ((ceiling - active.cost) / costPerHour) * HOUR;
      if (t < active.end) hits = t;
    }
  }
  let last7dCost = 0;
  for (const u of usage) if (u.agent === "claude-code" && u.timestamp >= now - 7 * 24 * HOUR) last7dCost += prices.cost(u) ?? 0;
  return { active, ceiling, ceilingSource, costPerHour, hitsCeilingAt: hits, last7dCost };
}

export function windowName(min: number): string {
  if (min === 300) return "5-hour";
  if (min === 10080) return "weekly";
  if (min % 1440 === 0) return `${min / 1440}-day`;
  if (min % 60 === 0) return `${min / 60}-hour`;
  return `${min}-min`;
}

export function renderLimits(ledger: Ledger, prices: PriceBook, configuredCeiling: number | null, now = Date.now()): string {
  const out: string[] = [];

  out.push(bold("Claude Code"));
  const c = forecastClaude(ledger.usage, prices, configuredCeiling, now);
  if (!c.active) {
    out.push(dim("  No active 5-hour block. Your next message starts a new one."));
  } else {
    const a = c.active;
    out.push(`  Current block  ${localTime(a.start)} → ${localTime(a.end)}  (resets in ${duration(a.end - now)})`);
    out.push(`  Used so far    ${usd(a.cost)} API-equivalent, ${a.events} requests, burn ${usd(c.costPerHour)}/h`);
    if (c.ceiling) {
      const pct = (a.cost / c.ceiling) * 100;
      out.push(`  vs ceiling     ${bar(pct)} ${pct.toFixed(0)}% of ${usd(c.ceiling)} (${c.ceilingSource})`);
      if (c.hitsCeilingAt) out.push(`  ${yellow("Forecast")}       at this pace you reach the ceiling at ${localTime(c.hitsCeilingAt)} (in ${duration(c.hitsCeilingAt - now)})`);
      else out.push(`  ${green("Forecast")}       on pace to stay under the ceiling until reset`);
    }
  }
  out.push(dim(`  Last 7 days: ${usd(c.last7dCost)} API-equivalent. Claude Code logs don't include the official limit %, so the ceiling is a proxy; set it with --claude-ceiling <usd>.`));

  out.push("");
  out.push(bold("Codex"));
  const windows = forecastWindows(ledger.limits.filter((l) => l.agent === "codex"), now);
  if (windows.length === 0) out.push(dim("  No current rate-limit data in Codex logs."));
  for (const w of windows) {
    const label = windowName(w.windowMinutes).padEnd(7);
    const reset = w.resetsAt ? `resets in ${duration(w.resetsAt - now)}` : "";
    out.push(`  ${label} ${bar(w.usedPercent)} ${w.usedPercent.toFixed(0)}%  ${reset}${w.plan ? dim(`  plan: ${w.plan}`) : ""}`);
    if (w.hitsLimitAt) out.push(`          ${red("Forecast")} at ${w.ratePerHour!.toFixed(1)}%/h you hit the limit at ${localTime(w.hitsLimitAt)} (in ${duration(w.hitsLimitAt - now)})`);
    else if (w.ratePerHour) out.push(`          ${green("Forecast")} at ${w.ratePerHour.toFixed(1)}%/h you stay under the limit until reset`);
  }
  if (windows.length) out.push(dim(`  As of ${localTime(Math.max(...windows.map((w) => w.asOf)))} (last Codex activity).`));
  return out.join("\n");
}
