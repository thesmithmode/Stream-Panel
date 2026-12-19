/** Display-only formatting; server timestamps and calculations stay unchanged. */
const formats = new Map<number, Intl.NumberFormat>();
export function num(value: number, digits = 1) {
  let formatter = formats.get(digits);
  if (!formatter) {
    formatter = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: digits });
    formats.set(digits, formatter);
  }
  return formatter.format(value);
}
const whole = new Intl.NumberFormat('ru-RU');
export const pct = (fraction: number) => `${num(fraction * 100, fraction * 100 < 10 ? 1 : 0)}%`;
export function money(minor: string, currency: string) {
  const value = BigInt(minor),
    absolute = value < 0n ? -value : value;
  return `${value < 0n ? '-' : ''}${whole.format(absolute / 100n)},${String(absolute % 100n).padStart(2, '0')} ${currency}`;
}
const localYear = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Moscow', year: 'numeric' });
const shortDate = {
  timeZone: 'Europe/Moscow',
  day: 'numeric',
  month: 'long',
  hour: '2-digit',
  minute: '2-digit',
} as const;
const thisYear = new Intl.DateTimeFormat('ru-RU', shortDate);
const withYear = new Intl.DateTimeFormat('ru-RU', { ...shortDate, year: 'numeric' });
export function dateTime(at: number) {
  return (localYear.format(Date.now()) === localYear.format(at) ? thisYear : withYear).format(at);
}
