import type { Profile, Session, Summary } from './api';
import type { Changes } from './refresh-policy';
import type { View } from './route';
import type { CalendarDay } from '../../../packages/core/src/stream-calendar';

type Scope = { profile: Profile; tab: View; session: string; page: number; day: string | null };
type Snapshot = {
  changes: Changes;
  sessions: Session[];
  historyHasMore: boolean;
  summary: Summary;
  calendarDays: CalendarDay[] | null;
};
type Status<T> = { value: T; checkedAt: number; changes: Changes };

function key({ profile, tab, session, page, day }: Scope) {
  return JSON.stringify([profile, tab, session, page, day]);
}

/** One authenticated tab session. The last profile check can be newer than a restored report. */
export class PanelCache<T> {
  private readonly profiles = new Map<Profile, Status<T>>();
  private readonly screens = new Map<string, { revision: number; state: Snapshot }>();

  status(profile: Profile) {
    return this.profiles.get(profile);
  }

  needsStatus(profile: Profile, changes: Changes, now: number) {
    const prior = this.status(profile);
    // Storage and backup health have no revision in /changes.
    return (
      !prior ||
      now - prior.checkedAt >= 300000 ||
      prior.changes.connectionRevision !== changes.connectionRevision ||
      prior.changes.configRevision !== changes.configRevision ||
      prior.changes.dataEpoch !== changes.dataEpoch
    );
  }

  updateStatus(profile: Profile, changes: Changes, value: T, checkedAt = this.status(profile)?.checkedAt ?? 0) {
    this.profiles.set(profile, { changes, value, checkedAt });
  }

  save(scope: Scope, revision: number, state: Snapshot) {
    const id = key(scope);
    this.screens.delete(id);
    this.screens.set(id, { revision, state });
    if (this.screens.size > 24) this.screens.delete(this.screens.keys().next().value!);
  }

  restore(scope: Scope, revision: number) {
    const saved = this.screens.get(key(scope));
    if (saved?.revision !== revision) return;
    const { state } = saved;
    const latest = this.status(scope.profile);
    if (scope.tab !== 'overview' || !latest) return state;
    // Keep the original data revisions for validation. Only the live link is profile-wide.
    return { ...state, changes: { ...state.changes, activeStream: latest.changes.activeStream } };
  }

  clear() {
    this.screens.clear();
    this.profiles.clear();
  }
}
