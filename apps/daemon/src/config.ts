import { analyticsSettings, type AnalyticsSettings } from './analytics-settings.js';
import { clampChattersPollSeconds } from '../../../packages/core/src/presence.js';
import { normalizeBotLogin } from '../../../packages/core/src/bots.js';
import { mkdir, readFile, rename, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
export interface Tokens {
  access: string;
  refresh: string;
  expiresAt: number;
  userId: string;
  scopes: string[];
  /** Persisted terminal YouTube authorization failure; only a new OAuth grant clears it. */
  youtubeAuthBlocked?: string;
}
export type TwitchIntervalTime = 'clock' | 'elapsed';
export interface Config {
  version: 1;
  analyticsSettings?: AnalyticsSettings;
  // Keep presentation state outside the old, strictly validated analytics rules.
  twitchIntervalTime?: TwitchIntervalTime;
  coreAttendance80Applied?: boolean;
  daMoscowTimeConfirmed?: boolean; // Legacy display confirmation; not an API clock.
  daApiUtcClockApplied?: boolean;
  youtubeClientId?: string;
  youtubeAccountId?: string;
  youtubeClientSecret?: string;
  youtube?: Tokens;
  youtubeSecondary?: Tokens;
  youtubeSecondaryAccountId?: string;
  youtubeSecondaryClientId?: string;
  youtubeSecondaryClientSecret?: string;
  twitchClientId: string;
  twitch?: Tokens;
  daClientId: string;
  daClientSecret: string;
  daAccessToken: string;
  daRefreshToken: string;
  daUtcOffsetMinutes: number | null;
  chattersPollSeconds: number;
  /** Extra bot logins excluded from analytics aggregates (well-known list always applied). */
  excludedBotLogins: string[];
}
const defaults: Config = {
  version: 1,
  coreAttendance80Applied: true,
  twitchClientId: '',
  daClientId: '',
  daClientSecret: '',
  daAccessToken: '',
  daRefreshToken: '',
  daUtcOffsetMinutes: 0,
  chattersPollSeconds: 60,
  excludedBotLogins: ['jeetbot', 'streemelements', 'streamelements'],
};
export type ConfigurationPort = Pick<Configuration, 'value' | 'save'>;
export class Configuration {
  value: Config = { ...defaults, excludedBotLogins: [...defaults.excludedBotLogins] };
  private saving: Promise<void> = Promise.resolve();
  constructor(readonly dir: string) {}
  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    try {
      const saved = JSON.parse(await readFile(join(this.dir, 'secrets.json'), 'utf8')) as Config;
      if (saved.version !== 1) throw new Error('UNSUPPORTED_CONFIG');
      this.value = { ...defaults, ...saved };
      const storedRules = saved.analyticsSettings;
      const hasLegacyMode = !!storedRules && Object.hasOwn(storedRules, 'twitchIntervalTime');
      if (hasLegacyMode) {
        const { twitchIntervalTime, ...rules } = storedRules as AnalyticsSettings & { twitchIntervalTime?: unknown };
        this.value.analyticsSettings = analyticsSettings(rules);
        if (
          this.value.twitchIntervalTime === undefined &&
          (twitchIntervalTime === 'clock' || twitchIntervalTime === 'elapsed')
        )
          this.value.twitchIntervalTime = twitchIntervalTime;
      } else {
        this.value.analyticsSettings = analyticsSettings(storedRules);
      }
      // One-time upgrade for both existing profile configurations; subsequent custom values persist.
      if (!saved.coreAttendance80Applied) {
        this.value.analyticsSettings.regularThresholdPercent = 80;
        this.value.coreAttendance80Applied = true;
      }
      if (!saved.coreAttendance80Applied || hasLegacyMode) await this.save();
      this.value.youtubeAccountId = this.value.youtube?.userId ?? this.value.youtubeAccountId ?? '';
      this.value.chattersPollSeconds = clampChattersPollSeconds(this.value.chattersPollSeconds);
      this.value.excludedBotLogins = Array.isArray(this.value.excludedBotLogins)
        ? this.value.excludedBotLogins
            .filter((v): v is string => typeof v === 'string')
            .map((v) => v.trim())
            // Keep the legacy spelling: remove the old universal self-exclusion,
            // not the current channel login. Owners are excluded by ID per profile.
            .filter((v) => Boolean(v) && normalizeBotLogin(v) !== 'fullrandomname_twitch')
            .slice(0, 200)
        : [];
      this.value.excludedBotLogins = [...new Set([...defaults.excludedBotLogins, ...this.value.excludedBotLogins])];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  async save(): Promise<void> {
    const data = JSON.stringify(this.value);
    const path = join(this.dir, 'secrets.json');
    const operation = this.saving.then(async () => {
      const temporary = path + '.tmp';
      try {
        const handle = await open(temporary, 'w', 0o600);
        try {
          await handle.writeFile(data);
          await handle.chmod(0o600);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporary, path);
        if (process.platform !== 'win32') {
          const directory = await open(this.dir, 'r');
          try {
            await directory.sync();
          } finally {
            await directory.close();
          }
        }
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
    });
    this.saving = operation.catch(() => {});
    await operation;
  }
  publicView() {
    return {
      youtubeClientId: this.value.youtubeClientId ?? '',
      youtubeSecondaryClientId: this.value.youtubeSecondaryClientId ?? '',
      hasYoutubeSecondarySecret: !!this.value.youtubeSecondaryClientSecret,
      hasYoutubeSecret: !!this.value.youtubeClientSecret,
      analyticsSettings: analyticsSettings(this.value.analyticsSettings),
      twitchIntervalTime: this.value.twitchIntervalTime ?? 'clock',
      twitchClientId: this.value.twitchClientId,
      daClientId: this.value.daClientId,
      hasDaSecret: !!this.value.daClientSecret,
      hasDaToken: !!this.value.daAccessToken,
      daUtcOffsetMinutes: this.value.daUtcOffsetMinutes,
      chattersPollSeconds: this.value.chattersPollSeconds,
      excludedBotLogins: this.value.excludedBotLogins,
    };
  }
}

/** Expose one account through the collector contract without copying mutable tokens. */
export function secondaryYouTubeConfiguration(config: ConfigurationPort): ConfigurationPort {
  const value = new Proxy(config.value, {
    get(target, key) {
      const mapped = secondaryKey(key);
      return Reflect.get(target, mapped);
    },
    set(target, key, value) {
      return Reflect.set(target, secondaryKey(key), value);
    },
    deleteProperty(target, key) {
      return Reflect.deleteProperty(target, secondaryKey(key));
    },
  });
  return { value, save: () => config.save() };
}
function secondaryKey(key: string | symbol): string | symbol {
  return (
    (
      {
        youtube: 'youtubeSecondary',
        youtubeAccountId: 'youtubeSecondaryAccountId',
        youtubeClientId: 'youtubeSecondaryClientId',
        youtubeClientSecret: 'youtubeSecondaryClientSecret',
      } as Record<string, string>
    )[String(key)] ?? key
  );
}
