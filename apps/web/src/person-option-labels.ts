export type PersonOption = { id: string; display_name: string; sources?: string | null };
const platforms: Record<string, string> = { twitch: 'Twitch', youtube: 'YouTube', donationalerts: 'DonationAlerts' };
/** Distinguish actual target records without making every ordinary option a long technical label. */
export function personOptionLabels(options: readonly PersonOption[]) {
  const names = new Map<string, PersonOption[]>();
  const labels = new Map<string, string>();
  for (const option of options) {
    const key = option.display_name.trim().normalize('NFKC').toLocaleLowerCase('ru');
    const group = names.get(key) ?? [];
    group.push(option);
    names.set(key, group);
  }
  for (const group of names.values()) {
    if (group.length === 1) {
      labels.set(group[0]!.id, group[0]!.display_name);
      continue;
    }
    const sourceNames = new Map<string, PersonOption[]>();
    for (const option of group) {
      const sources =
        [
          ...new Set(
            (option.sources ?? '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        ]
          .sort()
          .map((s) => platforms[s] ?? s)
          .join(' + ') || 'без площадки';
      const matches = sourceNames.get(sources) ?? [];
      matches.push(option);
      sourceNames.set(sources, matches);
    }
    for (const [source, options] of sourceNames)
      for (const option of options) {
        let length = 4;
        while (
          length < option.id.length &&
          options.some((other) => other.id !== option.id && other.id.slice(0, length) === option.id.slice(0, length))
        )
          length++;
        const suffix = options.length > 1 ? ' · #' + option.id.slice(0, length) : '';
        labels.set(option.id, option.display_name + ' · ' + source + suffix);
      }
  }
  return labels;
}
