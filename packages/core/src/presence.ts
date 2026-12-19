import { assertTimestamp } from './domain.js';

export interface PresencePoll {
  startedAtMs: number;
  completedAtMs: number;
  status: 'complete' | 'partial' | 'failed';
  userIds: readonly string[];
  userNames?: Readonly<Record<string, string>>;
}

export interface PresenceMinute {
  minuteStartMs: number;
  state: 'observed' | 'not_observed' | 'unknown' | 'break';
}

// Complete polls cover [startedAtMs, completedAtMs] minute buckets (inclusive).
// Callers set startedAtMs to the previous successful poll completion so the
// observation spans the whole interval, not only the completion minute.
// Partial/failed polls cannot produce a negative observation.
export function presenceMinutes(
  polls: readonly PresencePoll[],
  userId: string,
  fromMs: number,
  toMs: number,
): PresenceMinute[] {
  assertTimestamp(fromMs);
  assertTimestamp(toMs);
  if (fromMs % 60_000 || toMs % 60_000 || toMs < fromMs || toMs - fromMs > 31 * 86_400_000) {
    throw new Error('INVALID_MINUTE_RANGE');
  }
  // Difference arrays count overlapping complete intervals. The extra slot
  // closes the last interval without losing an inclusive completion minute.
  const length = (toMs - fromMs) / 60_000;
  const complete = new Int32Array(length + 1);
  const observed = new Int32Array(length + 1);
  for (const poll of polls) {
    assertTimestamp(poll.startedAtMs);
    assertTimestamp(poll.completedAtMs);
    if (poll.completedAtMs < poll.startedAtMs) throw new Error('INVALID_POLL_WINDOW');
    if (poll.status !== 'complete') continue;
    const start = Math.max(0, Math.floor((poll.startedAtMs - fromMs) / 60_000));
    const end = Math.min(length, Math.floor((poll.completedAtMs - fromMs) / 60_000) + 1);
    if (start >= end) continue;
    complete[start]!++;
    complete[end]!--;
    if (poll.userIds.includes(userId)) {
      observed[start]!++;
      observed[end]!--;
    }
  }
  const result: PresenceMinute[] = [];
  let active = 0,
    seen = 0;
  for (let i = 0; i < length; i++) {
    active += complete[i]!;
    seen += observed[i]!;
    result.push({
      minuteStartMs: fromMs + i * 60_000,
      state: seen > 0 ? 'observed' : active > 0 ? 'not_observed' : 'unknown',
    });
  }
  return result;
}

export function clampChattersPollSeconds(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 60;
  return Math.min(120, Math.max(60, Math.round(n)));
}

/** Inclusive minute buckets covered by a complete poll window (same as presenceMinutes). */
export function pollCoveredMinutes(
  startedAtMs: number,
  completedAtMs: number,
  fromMs?: number,
  toMs?: number,
): number[] {
  assertTimestamp(startedAtMs);
  assertTimestamp(completedAtMs);
  if (completedAtMs < startedAtMs) throw new Error('INVALID_POLL_WINDOW');
  const first = Math.ceil(Math.max(Math.floor(startedAtMs / 60_000) * 60_000, fromMs ?? 0) / 60_000) * 60_000;
  const out: number[] = [];
  for (let minute = first; minute <= completedAtMs && minute < (toMs ?? Infinity); minute += 60_000) {
    out.push(minute);
  }
  return out;
}
