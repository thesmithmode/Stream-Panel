import type { InsightEvidence, Stream } from './insights.js';

export const pct = (a: number, b: number) => Math.round((a / b) * 100);
export const decimal = (n: number) => n.toLocaleString('ru-RU', { maximumFractionDigits: 1 });
export const evidence = (s: Stream): InsightEvidence => ({ sessionId: s.id, at: s.at, label: s.title });
export function append<T>(a: T[], b: T, limit = 8) {
  if (a.length < limit) a.push(b);
}
