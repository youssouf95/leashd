const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
export const bold = wrap("1");
export const dim = wrap("2");
export const red = wrap("31");
export const green = wrap("32");
export const yellow = wrap("33");
export const cyan = wrap("36");

export function num(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

export function compact(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (a >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(Math.round(n));
}

export function usd(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return "?";
  if (n > 0 && n < 0.01) return "<$0.01";
  return "$" + n.toFixed(2);
}

export function duration(ms: number): string {
  if (ms < 0) ms = 0;
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function localDay(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function localTime(ts: number): string {
  const d = new Date(ts);
  return `${localDay(ts)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// eslint-disable-next-line no-control-regex
const visible = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;

/** Render rows as an aligned table. Columns listed in `right` are right-aligned. */
export function table(headers: string[], rows: string[][], right: number[] = []): string {
  const widths = headers.map((h, i) => Math.max(visible(h), ...rows.map((r) => visible(r[i] ?? ""))));
  const pad = (s: string, i: number) => {
    const gap = " ".repeat(Math.max(0, widths[i] - visible(s)));
    return right.includes(i) ? gap + s : s + gap;
  };
  const line = (r: string[]) => r.map((c, i) => pad(c ?? "", i)).join("  ");
  const sep = widths.map((w) => "─".repeat(w)).join("  ");
  return [bold(line(headers)), dim(sep), ...rows.map(line)].join("\n");
}

export function bar(pct: number, width = 20): string {
  const p = Math.max(0, Math.min(100, pct));
  const filled = Math.round((p / 100) * width);
  const s = "█".repeat(filled) + "░".repeat(width - filled);
  return p >= 90 ? red(s) : p >= 70 ? yellow(s) : green(s);
}
