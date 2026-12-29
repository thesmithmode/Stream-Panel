import type {
  Category,
  Cohorts,
  InsightCard,
  InsightEvidence,
  InsightGroup,
  InsightPerson,
  Money,
  PeopleMap,
  Slot,
  Stream,
} from './insights.js';
import { append, decimal, evidence, pct } from './insight-helpers.js';

export class HistoricalInsightCards {
  constructor(
    private people: PeopleMap,
    private slots: Map<string, Slot>,
    private categories: Map<string, Category>,
    private streams: Stream[],
    private local: (at: number) => { day: string; hour: number; date: string; minute: number },
  ) {}
  card(
    kind: string,
    group: InsightGroup,
    title: string,
    detail: string,
    basis: string,
    action: string,
    score: number,
    sampleSize: number,
    proof: InsightEvidence[],
    personId?: string,
  ): InsightCard {
    return {
      id: JSON.stringify([kind, personId, title, detail, proof[0]?.sessionId, proof[0]?.at]),
      kind,
      group,
      title,
      detail,
      basis,
      action,
      score,
      sampleSize,
      evidence: proof,
      ...(personId ? { personId, personName: this.people.get(personId)!.name } : {}),
    };
  }
  tallyCohort(cohorts: Cohorts, p: InsightPerson) {
    if (
      p.firstIndex >= 0 &&
      p.firstCategory &&
      this.categories.has(p.firstCategory) &&
      this.streams.length - 1 - p.firstIndex >= 3 &&
      this.streams.slice(p.firstIndex + 1, p.firstIndex + 4).every((s) => s.closed && s.known)
    ) {
      const cohort = cohorts.get(p.firstCategory) ?? { total: 0, returned: 0, evidence: [] };
      cohort.total++;
      cohort.returned += Number(p.returned);
      const first = this.streams[p.firstIndex]!;
      if (!cohort.evidence.some((e) => e.sessionId === first.id)) append(cohort.evidence, evidence(first));
      cohorts.set(p.firstCategory, cohort);
    }
  }
  *supportCards(money: Money, focus: Stream | undefined): Generator<InsightCard> {
    if (!focus)
      for (const [currency, m] of money) {
        if (m.supporters >= 2 && m.top * 100n >= m.total * 60n)
          yield this.card(
            'support_concentration',
            'support',
            `${m.person.name} обеспечивает основную поддержку`,
            `${Number((m.top * 100n) / m.total)}% суммы донатов в ${currency} приходится на одного человека. Всего известных участников поддержки: ${m.supporters}.`,
            'Валюты считаются отдельно. Анонимные суммы включены в итог, но не приписаны одному человеку.',
            'Учитывай зависимость дохода от одного участника при оценке роста канала.',
            85,
            m.supporters,
            m.person.supportEvidence ?? [],
            m.person.id,
          );
      }
  }
  *categoryReturnCards(cohorts: Cohorts, focus: Stream | undefined): Generator<InsightCard> {
    const mature = [...cohorts]
        .filter(([, c]) => c.total >= 5)
        .sort((a, b) => b[1].returned / b[1].total - a[1].returned / a[1].total),
      bestC = mature[0],
      worstC = mature.at(-1);
    if (
      !focus &&
      bestC &&
      worstC &&
      bestC !== worstC &&
      bestC[1].returned / bestC[1].total - worstC[1].returned / worstC[1].total >= 0.3
    )
      yield this.card(
        'category_return',
        'content',
        `${this.categories.get(bestC[0])!.name} чаще приводит возвращающихся участников`,
        `${bestC[1].returned} из ${bestC[1].total} впервые замеченных в периоде участников вернулись в течение следующих трёх эфиров; в ${this.categories.get(worstC[0])!.name} — ${worstC[1].returned} из ${worstC[1].total}.`,
        'Это первое наблюдение в выбранном периоде, а не доказанный первый визит на канал. У всех были три следующих эфира с полными данными Twitch.',
        'Оценивай не только размер аудитории категории, но и последующие возвращения.',
        90,
        bestC[1].total + worstC[1].total,
        [...bestC[1].evidence, ...worstC[1].evidence],
      );
  }
  *slotCards(reliable: Slot[], focus: Stream | undefined): Generator<InsightCard> {
    for (const slot of this.slots.values()) {
      const day = slot.key.split(':')[0],
        others = reliable.filter((s) => s !== slot && s.key.split(':')[0] === day),
        baselineMinutes = others.reduce((n, s) => n + s.viewerMinutes, 0),
        baseline = baselineMinutes ? others.reduce((n, s) => n + s.viewerSum, 0) / baselineMinutes : 0,
        mean = slot.viewerSum / slot.viewerMinutes;
      if (!focus && reliable.includes(slot) && baseline > 0 && mean >= baseline * 1.3 && mean - baseline >= 2) {
        const starts = this.streams.filter((s) => s.day === day),
          missed = starts.filter((s) => {
            const end = this.local(s.end - 1);
            return (
              s.closed &&
              !s.slots.includes(slot.key) &&
              end.day === day &&
              end.date === this.local(s.at).date &&
              end.hour < Number(slot.key.split(':')[1])
            );
          });
        yield this.card(
          'strong_hour',
          'schedule',
          `${slot.label} · аудитория выше`,
          `${decimal(mean)} зрителя в среднем против ${decimal(baseline)} в других изученных часах этого дня.${missed.length ? ` ${missed.length} эфиров этого дня закончились раньше этого окна.` : ''}`,
          `${slot.visits} эфиров; ${Math.round(slot.viewerMinutes)} минут замеров. Категория и длительность эфира могут влиять на разницу.`,
          'Стоит проверить это окно в нескольких сопоставимых эфирах. Неизученные часы не оцениваются.',
          90,
          slot.visits,
          slot.evidence,
        );
      }
      if (!focus && slot.visits >= 3 && slot.dates.length >= 3 && slot.donorVisits >= 3 && slot.donors.length >= 2)
        yield this.card(
          'donor_window',
          'support',
          `${slot.label} · окно поддержки`,
          `Донаты на ${slot.donorVisits} из ${slot.visits} эфиров в этом окне; поддержка от ${slot.donors.length} известных участников.`,
          'Подтверждённое время донатов и установленные связи аккаунтов. Сумма не используется для выбора окна: один крупный донат не создаёт закономерность.',
          'Учитывай окно поддержки вместе с числом зрителей и своим расписанием.',
          85,
          slot.visits,
          slot.evidence,
        );
    }
  }
  *dailyCards(reliable: Slot[], focus: Stream | undefined): Generator<InsightCard> {
    // Pool the same clock hour across dates. Exact weekday windows need weeks of
    // history; a repeated daily opportunity can already be useful in a seven-day view.
    const hourly = new Map<string, Slot>();
    for (const slot of this.slots.values()) {
      const key = slot.key.split(':')[1]!,
        row = hourly.get(key) ?? {
          ...slot,
          key,
          label: `${key.padStart(2, '0')}:00–${String((Number(key) + 1) % 24).padStart(2, '0')}:00`,
          visits: 0,
          known: 0,
          viewerSum: 0,
          viewerMinutes: 0,
          minutes: 0,
          donorVisits: 0,
          donors: [],
          dates: [],
          evidence: [],
        };
      for (const field of ['visits', 'known', 'viewerSum', 'viewerMinutes', 'minutes', 'donorVisits'] as const)
        row[field] += slot[field];
      row.donors = [...new Set([...row.donors, ...slot.donors])];
      row.dates = [...new Set([...row.dates, ...slot.dates])];
      for (const e of slot.evidence) append(row.evidence, e);
      hourly.set(key, row);
    }
    const hours = [...hourly.values()].filter(
        (h) => h.visits >= 3 && h.dates.length >= 3 && h.viewerMinutes >= h.minutes * 0.8,
      ),
      bestHour = [...hours].sort((a, b) => b.viewerSum / b.viewerMinutes - a.viewerSum / a.viewerMinutes)[0];
    if (!focus && bestHour && !reliable.some((s) => s.key.split(':')[1] === bestHour.key)) {
      const others = hours.filter((h) => h !== bestHour),
        minutes = others.reduce((n, h) => n + h.viewerMinutes, 0),
        baseline = minutes ? others.reduce((n, h) => n + h.viewerSum, 0) / minutes : 0,
        mean = bestHour.viewerSum / bestHour.viewerMinutes;
      if (baseline >= 1 && mean >= baseline * 1.3 && mean - baseline >= 2)
        yield this.card(
          'daily_audience_window',
          'schedule',
          `${bestHour.label} · сильное время эфира`,
          `${decimal(mean)} зрителя в среднем против ${decimal(baseline)} в других измеренных часах; ${bestHour.visits} эфиров в этом окне.`,
          'Часы объединены по разным дням недели в выбранном часовом поясе. Не менее трёх дат и 80% полноты замеров. Это наблюдаемая связь, а не обещание роста.',
          '',
          85,
          bestHour.visits,
          bestHour.evidence,
        );
    }
    yield* this.dailySupportCards(hourly, focus);
  }
  private *dailySupportCards(hourly: Map<string, Slot>, focus: Stream | undefined): Generator<InsightCard> {
    for (const h of hourly.values())
      if (
        !focus &&
        h.donorVisits >= 3 &&
        h.donors.length >= 2 &&
        h.dates.length >= 3 &&
        ![...this.slots.values()].some(
          (s) => s.key.split(':')[1] === h.key && s.donorVisits >= 3 && s.donors.length >= 2,
        )
      )
        yield this.card(
          'daily_support_window',
          'support',
          `${h.label} · повторяющаяся поддержка`,
          `Донаты на ${h.donorVisits} из ${h.visits} эфиров в этом часовом окне, от ${h.donors.length} известных участников.`,
          'Подтверждённое время донатов, объединённое по разным дням недели. Только часы, когда шёл эфир.',
          '',
          80,
          h.visits,
          h.evidence,
        );
  }
  *categoryCards(focus: Stream | undefined): Generator<InsightCard> {
    const categories = [...this.categories.values()]
      .filter((c) => c.visits >= 4 && c.viewerMinutes / c.minutes >= 0.8)
      .sort((a, b) => b.viewerSum / b.viewerMinutes - a.viewerSum / a.viewerMinutes);
    const best = categories[0],
      worst = categories.at(-1);
    if (
      !focus &&
      best &&
      worst &&
      best !== worst &&
      best.viewerSum / best.viewerMinutes >= Math.max(2, worst.viewerSum / worst.viewerMinutes) * 1.3
    )
      yield this.card(
        'category_audience',
        'content',
        `${best.name} собирает больше зрителей`,
        `${decimal(best.viewerSum / best.viewerMinutes)} зрителя в среднем против ${decimal(worst.viewerSum / worst.viewerMinutes)} в ${worst.name}.`,
        `${best.visits} и ${worst.visits} эфиров. Это связь с категорией; время и состав аудитории могут различаться.`,
        'Сравни категории в одинаковые часы, прежде чем менять контент.',
        80,
        best.visits + worst.visits,
        [...best.evidence, ...worst.evidence],
      );
  }
  *closedStreamCards(closed: Stream[], focus: Stream | undefined): Generator<InsightCard> {
    const falling = closed.filter(
        (s) => s.duration >= 120 && s.early !== null && s.early >= 3 && s.late !== null && s.late <= s.early * 0.6,
      ),
      long = closed.filter((s) => s.duration >= 120 && s.early !== null && s.late !== null);
    if (!focus && long.length >= 5 && falling.length / long.length >= 0.8)
      yield this.card(
        'late_decline',
        'schedule',
        'Длинные эфиры часто заканчиваются со спадом',
        `На ${falling.length} из ${long.length} длинных эфиров аудитория в последние 30 минут была минимум на 40% ниже первых 30 минут.`,
        'Эфиры от двух часов; минимум 20 полных замеров в каждом сравниваемом отрезке.',
        'Проверь более короткий формат. По этим данным нельзя отделить усталость аудитории от времени суток.',
        85,
        long.length,
        falling.map(evidence).slice(0, 8),
      );
    const concentrated = closed.filter((s) => s.messages >= 30 && s.chatters >= 3 && s.topMessages / s.messages >= 0.7);
    if (!focus && concentrated.length >= 3)
      yield this.card(
        'chat_concentration',
        'stream',
        'Активность чата часто держится на одном участнике',
        `На ${concentrated.length} из ${closed.length} завершённых эфиров один человек написал не менее 70% сообщений.`,
        'Каждый отмеченный эфир: от 30 сообщений и минимум три автора.',
        'Оценивай вместе число пишущих людей и сообщения, чтобы не принять активность одного за рост всего чата.',
        70,
        concentrated.length,
        concentrated.slice(-8).map(evidence),
      );
  }
  *streamCards(closed: Stream[], focus: Stream | undefined): Generator<InsightCard> {
    const candidates = focus ? [focus] : closed;
    for (const s of candidates) {
      if (focus)
        for (const pause of s.restarts)
          yield this.card(
            'restart_return',
            'stream',
            'Участники после перезапуска',
            `После перерыва снова замечены ${pause.returned} из ${pause.before} участников, присутствовавших в последние пять минут перед ним.`,
            'Сравниваются наблюдения Twitch до перерыва и в первые 15 минут после возобновления; это не список видеозрителей.',
            'Так можно оценить последствия обрыва поимённо, а не только по общему счётчику.',
            85,
            pause.before,
            [{ ...evidence(s), at: pause.at }],
          );
      if (focus && s.messages >= 30 && s.chatters >= 3 && s.topMessages / s.messages >= 0.7)
        yield this.card(
          'chat_concentration',
          'stream',
          'Активность чата держится на одном участнике',
          `${pct(s.topMessages, s.messages)}% сообщений написал один человек; всего писали ${s.chatters} участников.`,
          `${s.messages} сообщений в эфире. Число сообщений и широта участия — разные показатели.`,
          'Оценивай вместе количество пишущих людей и сообщения, чтобы не принять активность одного за рост всего чата.',
          70,
          s.chatters,
          [evidence(s)],
        );
      if (focus && s.mean !== null) {
        const prior = closed.filter(
          (x) =>
            x.id !== focus.id &&
            x.at < focus.at &&
            x.mean !== null &&
            x.categories.some((c) => focus.categories.includes(c)),
        );
        if (prior.length >= 5) {
          const means = prior.map((s) => s.mean!).sort((a, b) => a - b),
            median = means[Math.floor(means.length / 2)]!;
          if (median >= 2 && (s.mean >= median * 1.3 || s.mean <= median * 0.7))
            yield this.card(
              'stream_audience',
              'stream',
              'Аудитория заметно отличается от привычной',
              `В среднем ${decimal(s.mean)} зрителя; медиана предыдущих эфиров с общей категорией — ${decimal(median)}.`,
              `${prior.length} предыдущих эфиров; полнота замеров не ниже 80%. Расписание и длительность могут различаться.`,
              'Посмотри график и состав участников, чтобы понять, где возникла разница.',
              90,
              prior.length,
              [evidence(s), ...prior.slice(-5).map(evidence)],
            );
        }
      }
    }
  }
}
