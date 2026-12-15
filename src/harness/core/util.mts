export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function codePointLength(text: string): number {
  return Array.from(text).length;
}

export function sliceCodePoints(text: string, limit: number): string {
  if (limit <= 0) return "";
  const chars = Array.from(text);
  return chars.length <= limit ? text : chars.slice(0, limit).join("");
}

export function formatFixedZero(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value)) return String(value);
  const sign = value < 0 ? "-" : "";
  const absolute = Math.abs(value);
  const floor = Math.floor(absolute);
  const fraction = absolute - floor;
  if (fraction > 0.5) return sign + String(floor + 1);
  if (fraction < 0.5) return sign + String(floor);
  return sign + String(floor % 2 === 0 ? floor : floor + 1);
}
