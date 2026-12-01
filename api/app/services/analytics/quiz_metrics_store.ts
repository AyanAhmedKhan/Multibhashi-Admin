import db from '@adonisjs/lucid/services/db'
import { DAY_MS, istDayLabel, istDayOf, istDayStart } from '#helpers/ist'
import quizAnalytics, { type AnswerRow } from '#services/analytics/quiz_analytics'
import {
  DEFINITION_VERSION,
  METRICS,
  METRIC_BY_KEY,
  MIN_QUIZ_SAMPLE,
  QUIZ_SEGMENT,
  SETTLE,
  answerMetrics,
  attemptMetrics,
  combine,
  compareSameQuizzes,
  compareWindows,
  costMetrics,
  eventMetrics,
  histVariance,
  impactWindows,
  isFinal,
  outageDays,
  quizOfSegment,
  type AttemptDevice,
  type AttemptRow,
  type CostDay,
  type MetricEvent,
  type MetricRow,
  type QuizTotals,
} from '#services/analytics/quiz_metrics'
import { allocate, type AnswerFacts, type DayActuals, type Rates } from '#services/analytics/quiz_allocation'
import { providerActuals, ratesFor, type ProviderDbRow } from '#services/analytics/quiz_cost'
import { costModelStore } from '#services/analytics/cost_model'
import providerSync from '#services/analytics/provider_sync'
import { googleIsQuizSpeech, openaiIsQuiz } from '#services/analytics/cost_attribution'
import quizReleases from '#services/analytics/quiz_releases'

/**
 * Writes and reads console_quiz_daily_metrics (docs/QUIZ_OBSERVABILITY.md §7).
 *
 * A run computes every metric for a window of IST days from the live answer tables, the
 * app's events and the synced provider bills, a few days at a time, and replaces that
 * window's rows that are not final yet. Final rows (settled days, see isFinal) are left
 * exactly as they are unless `force`, so the "before" a fix is judged against never moves.
 */

/** The baseline starts here: the synced billing export covers 31 Aug 2026 on. */
export const BACKFILL_FROM = '2026-09-01'
/** Days per chunk: about 25k answers and their events at today's volume. */
const CHUNK_DAYS = 4
const TABLE = 'console_quiz_daily_metrics'
const n = (v: unknown) => Number(v ?? 0)
const dayNum = (label: string) => Math.round(Date.parse(`${label}T00:00:00Z`) / DAY_MS)

export interface QuizStart {
  userId: number
  quizId: number
  at: number
  device: string | null
  appVersion: string | null
}

/** How far before an attempt its quiz_start may be (the quiz screen opened, then the learner answered). */
export const START_MATCH = { beforeMs: 6 * 3_600_000, afterMs: 60_000 }

/**
 * The device and app version of an attempt or answer: the learner's latest quiz_start of that
 * quiz at most 6 h before it (a minute after, for clock skew). quiz_start carries no attempt
 * id, so this is the closest link there is; unmatched → null ("device:unknown").
 */
export function deviceMatcher(starts: QuizStart[]) {
  const byKey = new Map<string, QuizStart[]>()
  for (const s of starts) {
    const k = `${s.userId}|${s.quizId}`
    if (!byKey.has(k)) byKey.set(k, [])
    byKey.get(k)!.push(s)
  }
  for (const list of byKey.values()) list.sort((a, b) => a.at - b.at)
  return (userId: number, quizId: number, atMs: number | null): AttemptDevice | null => {
    if (atMs === null) return null
    const list = byKey.get(`${userId}|${quizId}`)
    if (!list) return null
    let lo = 0
    let hi = list.length - 1
    let found = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (list[mid].at <= atMs + START_MATCH.afterMs) {
        found = mid
        lo = mid + 1
      } else hi = mid - 1
    }
    if (found < 0 || list[found].at < atMs - START_MATCH.beforeMs) return null
    return { device: list[found].device, appVersion: list[found].appVersion }
  }
}

/**
 * What an attempt's own quiz events say about the device: they carry user_quiz_log_id, the
 * phone OS the app reported (metadata.os, from the telemetry release on) and the session's
 * device and app version. A firm link, where quiz_start is matched by time.
 */
export function attemptDevices(events: Pick<MetricEvent, 'logId' | 'os' | 'inApp' | 'device' | 'appVersion'>[]) {
  const out = new Map<number, Required<AttemptDevice>>()
  for (const e of events) {
    if (e.logId === null) continue
    const cur = out.get(e.logId) ?? { device: null, appVersion: null, os: null, inApp: false }
    cur.os ??= e.os
    cur.device ??= e.device
    cur.appVersion ??= e.appVersion
    if (e.inApp) cur.inApp = true
    out.set(e.logId, cur)
  }
  return out
}

/** The quiz_start match, with the attempt's own events filling the OS and any gap. */
export function withAttemptDevice(matched: AttemptDevice | null, own: Required<AttemptDevice> | undefined): AttemptDevice | null {
  if (!own) return matched
  return {
    device: matched?.device ?? own.device,
    appVersion: matched?.appVersion ?? own.appVersion,
    os: own.os,
    inApp: own.inApp,
  }
}

/** Seconds in a GCP usage quantity, by its unit; null for a unit that isn't time. */
export function speechSeconds(unit: string, quantity: number) {
  const u = unit.toLowerCase()
  if (['s', 'second', 'seconds'].includes(u)) return quantity
  if (['min', 'minute', 'minutes'].includes(u)) return quantity * 60
  if (['h', 'hour', 'hours'].includes(u)) return quantity * 3600
  return null
}

const OPENAI_TOKENS = new Set(['input_tokens', 'cached_input_tokens', 'output_tokens'])

export interface RunResult {
  from: string
  to: string
  definitionVersion: number
  chunks: { from: string; to: string; rows: number; kept: number; answers: number; attempts: number; events: number }[]
  written: number
  keptFinal: number
}

class QuizMetricsStore {
  /**
   * Compute and store IST days [from, to] (labels, inclusive). `force` also rewrites final rows
   * (only after a definition bug fix; a new definition belongs in a new DEFINITION_VERSION).
   */
  async run({ from, to, force = false }: { from: string; to: string; force?: boolean }): Promise<RunResult> {
    const first = dayNum(from)
    const last = dayNum(to)
    if (!(first <= last)) throw new Error(`empty window ${from} → ${to}`)
    const result: RunResult = { from, to, definitionVersion: DEFINITION_VERSION, chunks: [], written: 0, keptFinal: 0 }
    const model = await costModelStore.get()
    const status = await providerSync.status()
    for (let start = first; start <= last; start += CHUNK_DAYS) {
      const end = Math.min(last + 1, start + CHUNK_DAYS)
      const c = await this.chunk(start, end, { force, model, status })
      result.chunks.push(c)
      result.written += c.rows
      result.keptFinal += c.kept
    }
    return result
  }

  private async chunk(
    fromDay: number,
    toDay: number,
    ctx: { force: boolean; model: Awaited<ReturnType<typeof costModelStore.get>>; status: Awaited<ReturnType<typeof providerSync.status>> }
  ) {
    const from = istDayLabel(fromDay)
    const to = istDayLabel(toDay)
    const fromMs = istDayStart(fromDay)
    const toMs = istDayStart(toDay)
    const [{ rows: answersRaw }, attemptsRaw, events, starts, providerRows] = await Promise.all([
      quizAnalytics.answersBetween(fromDay, toDay),
      quizAnalytics.attemptsBetween(fromDay, toDay),
      // 30 minutes past the window: "stuck after a timeout" looks ahead
      quizAnalytics.metricEventsBetween(fromMs, toMs + 30 * 60_000),
      quizAnalytics.quizStartsBetween(fromMs - DAY_MS, toMs + DAY_MS),
      db
        .from('console_ai_provider_daily')
        .where('day', '>=', from)
        .where('day', '<', to)
        .select(db.raw('DATE_FORMAT(day, "%Y-%m-%d") as day'), 'provider', 'scope', 'item', 'unit', 'quantity', 'cost_usd', 'credits_usd', 'source'),
    ])
    const answers = answersRaw.filter((a) => a.day >= from && a.day < to)
    const attempts = attemptsRaw.filter((a) => a.day >= from && a.day < to)
    const match = deviceMatcher(starts)
    // The app's user_quiz_log_id is a user_quiz_logs id: only course attempts can be linked by it
    // (webinar logs are another table whose ids can collide), as in recordedSeconds
    const own = attemptDevices(events)
    const ownOf = (context: AnswerRow['context'], logId: number) => (context === 'course' ? own.get(logId) : undefined)
    const answerDevice = (a: AnswerRow) => withAttemptDevice(match(a.userId, a.quizId, a.startMs ?? a.endMs), ownOf(a.context, a.logId))
    const attemptDevice = (a: AttemptRow) => withAttemptDevice(match(a.userId, a.quizId, a.startMs), ownOf(a.context, a.logId))
    const dayOf = (ms: number) => istDayLabel(istDayOf(ms))

    const rows: MetricRow[] = [
      ...answerMetrics(answers, answerDevice, from, to),
      ...attemptMetrics(attempts, attemptDevice, from, to),
      ...eventMetrics(events, dayOf, from, to),
      ...costMetrics(this.costDays(fromDay, toDay, answers, attempts, events, providerRows, ctx)),
    ]
    const { written, kept } = await this.store(rows, from, to, ctx.force)
    return { from, to: istDayLabel(toDay - 1), rows: written, kept, answers: answers.length, attempts: attempts.length, events: events.length }
  }

  private costDays(
    fromDay: number,
    toDay: number,
    answers: AnswerRow[],
    attempts: AttemptRow[],
    events: Parameters<typeof quizAnalytics.recordedSeconds>[1],
    rawRows: Record<string, unknown>[],
    ctx: { model: Awaited<ReturnType<typeof costModelStore.get>>; status: Awaited<ReturnType<typeof providerSync.status>> }
  ): CostDay[] {
    const rows: ProviderDbRow[] = rawRows.map((r) => ({
      day: String(r.day),
      provider: String(r.provider),
      scope: String(r.scope),
      item: String(r.item),
      unit: String(r.unit),
      quantity: n(r.quantity),
      costUsd: n(r.cost_usd),
      creditsUsd: n(r.credits_usd),
      source: String(r.source),
    }))
    const { model, status } = ctx
    const labels = Array.from({ length: toDay - fromDay }, (_, i) => istDayLabel(fromDay + i))
    const actuals: Map<string, DayActuals> = providerActuals(
      rows,
      model,
      {
        google: { from: status.google.earliestDay, through: status.google.lastRun?.dataThrough ?? null },
        openai: { from: status.openai.earliestDay, through: status.openai.lastRun?.dataThrough ?? null },
      },
      status.rules
    ).actualsFor(labels)
    const recorded = quizAnalytics.recordedSeconds(answers, events)
    const facts: AnswerFacts[] = answers.map((a) => ({
      key: a.key,
      type: a.type,
      day: a.day,
      path: a.path,
      words: a.words,
      sentences: a.sentences,
      attempts: a.attempts,
      recordedSeconds: recorded.get(a.key) ?? null,
      notMarked: a.notMarked,
    }))
    const rateMemo = new Map<string, Rates>()
    const ratesOn = (day: string) => {
      if (!rateMemo.has(day)) rateMemo.set(day, ratesFor(model, day))
      return rateMemo.get(day)!
    }
    const { days: pools } = allocate(facts, actuals, ratesOn)

    const out: CostDay[] = []
    for (const day of labels) {
      const pool = pools.get(day)
      if (!pool) continue
      const act = actuals.get(day)
      let billedSeconds: number | null = null
      if (act?.speechInr !== undefined) {
        billedSeconds = 0
        for (const r of rows) {
          if (r.day !== day || r.provider !== 'google' || !googleIsQuizSpeech(r, status.rules)) continue
          billedSeconds += speechSeconds(r.unit, r.quantity) ?? 0
        }
      }
      let openaiRequests: number | null = null
      let openaiTokens: number | null = null
      if (act?.markingInr !== undefined) {
        openaiRequests = 0
        openaiTokens = 0
        for (const r of rows) {
          if (r.day !== day || r.source !== 'openai_usage_api' || openaiIsQuiz(r.scope, status.rules) === false) continue
          if (r.unit === 'requests') openaiRequests += r.quantity
          else if (OPENAI_TOKENS.has(r.unit)) openaiTokens += r.quantity
        }
      }
      out.push({
        day,
        speechInr: pool.speech.inr,
        speechBasis: pool.speech.basis,
        markingInr: pool.marking.inr,
        markingBasis: pool.marking.basis,
        sqAnswers: pool.speech.answers,
        markedAnswers: pool.marking.answers,
        answers: answers.filter((a) => a.day === day).length,
        finishedSwAttempts: attempts.filter((a) => a.day === day && a.finished && a.speakingWriting > 0).length,
        billedSeconds,
        openaiRequests,
        openaiTokens,
      })
    }
    return out
  }

  /** Replace the window's non-final rows; final rows stay unless `force`. */
  private async store(rows: MetricRow[], from: string, to: string, force: boolean) {
    const today = istDayLabel(istDayOf(Date.now()))
    const key = (r: { day: string; metric: string; segment: string }) => `${r.day}|${r.metric}|${r.segment}`
    let written = 0
    let kept = 0
    await db.transaction(async (trx) => {
      const window = () => trx.from(TABLE).where('definition_version', DEFINITION_VERSION).where('day', '>=', from).where('day', '<', to)
      const frozen = new Set<string>()
      if (!force) {
        for (const r of await window().where('final', true).select(trx.raw('DATE_FORMAT(day, "%Y-%m-%d") AS day'), 'metric', 'segment')) {
          frozen.add(key({ day: String(r.day), metric: String(r.metric), segment: String(r.segment) }))
        }
        await window().where('final', false).delete()
      } else {
        await window().delete()
      }
      kept = frozen.size
      const computedAt = new Date()
      const insert = rows
        .filter((r) => METRIC_BY_KEY.has(r.metric) && !frozen.has(key(r)))
        .map((r) => ({
          day: r.day,
          metric: r.metric,
          segment: r.segment.slice(0, 64),
          definition_version: DEFINITION_VERSION,
          num: r.num,
          den: r.den,
          hist: r.hist ? JSON.stringify(r.hist) : null,
          basis: r.basis,
          final: isFinal(r, today),
          computed_at: computedAt,
        }))
      for (let i = 0; i < insert.length; i += 500) await trx.table(TABLE).multiInsert(insert.slice(i, i + 500))
      written = insert.length
    })
    return { written, kept }
  }

  /** What the baseline holds: days stored, which are frozen, and from when each source has data. */
  async status() {
    const base = () => db.from(TABLE).where('definition_version', DEFINITION_VERSION)
    const span = await base()
      .select(
        db.raw('DATE_FORMAT(MIN(day), "%Y-%m-%d") AS first_day'),
        db.raw('DATE_FORMAT(MAX(day), "%Y-%m-%d") AS last_day'),
        db.raw('COUNT(DISTINCT day) AS days'),
        db.raw('MAX(computed_at) AS computed_at')
      )
      .first()
    const finalThrough = await base().where('final', true).select(db.raw('DATE_FORMAT(MAX(day), "%Y-%m-%d") AS d')).first()
    // Per-quiz rows exist from the release that added them (or as far back as a backfill reached)
    const quizFrom = await base()
      .where('metric', 'sq_answers')
      .where('segment', 'like', `${QUIZ_SEGMENT}%`)
      .select(db.raw('DATE_FORMAT(MIN(day), "%Y-%m-%d") AS d'))
      .first()
    // By source, not by name: in LIKE an underscore matches any character (ev_% would match evidence_…)
    const firstOf = async (source: 'events' | 'bills') =>
      (
        await base()
          .whereIn(
            'metric',
            METRICS.filter((m) => m.source === source).map((m) => m.key)
          )
          .select(db.raw('DATE_FORMAT(MIN(day), "%Y-%m-%d") AS d'))
          .first()
      )?.d ?? null
    return {
      definitionVersion: DEFINITION_VERSION,
      backfillFrom: BACKFILL_FROM,
      firstDay: span?.first_day ?? null,
      lastDay: span?.last_day ?? null,
      days: n(span?.days),
      finalThrough: finalThrough?.d ?? null,
      lastComputedAt: span?.computed_at ?? null,
      eventsFrom: await firstOf('events'),
      costFrom: await firstOf('bills'),
      quizFrom: quizFrom?.d ?? null,
    }
  }

  /** One metric's daily rows (a segment, a window), for charts and checks. */
  async series(metric: string, segment: string, from: string, to: string) {
    const rows = await db
      .from(TABLE)
      .where('definition_version', DEFINITION_VERSION)
      .where('metric', metric)
      .where('segment', segment)
      .where('day', '>=', from)
      .where('day', '<=', to)
      .orderBy('day', 'asc')
      .select(db.raw('DATE_FORMAT(day, "%Y-%m-%d") AS day'), 'num', 'den', 'hist', 'basis', 'final')
    return rows.map((r: Record<string, unknown>) => ({
      day: String(r.day),
      num: n(r.num),
      den: n(r.den),
      hist: r.hist === null || r.hist === undefined ? null : ((typeof r.hist === 'string' ? JSON.parse(r.hist) : r.hist) as number[]),
      basis: (r.basis as string) ?? null,
      final: !!r.final,
    }))
  }

  /**
   * Before vs after one logged change, for one segment: every stored metric over the window
   * before the deploy day and the window after it (impactWindows), compared by compareWindows.
   * Cost metrics only when `includeCost`. A change that hasn't reached learners has no windows.
   */
  async impact({
    releaseId,
    segment = 'all',
    windowDays = 28,
    skipDays = 3,
    includeCost,
    outages = 'exclude',
  }: {
    releaseId: number
    segment?: string
    windowDays?: number
    skipDays?: number
    includeCost: boolean
    outages?: 'exclude' | 'include'
  }) {
    const release = await quizReleases.find(releaseId)
    if (!release.deployedAt) return { release, segment, windows: null, metrics: [], segments: [], outages: null, quizMix: null }
    const status = await this.status()
    // The after window stops at the last settled day. Today is partial, and an attempt
    // started in the last few days can still be finished, so those days read low.
    const settledThrough = status.finalThrough ?? istDayLabel(istDayOf(Date.now()) - SETTLE.days)
    const w = { ...impactWindows(release.deployedAt, { windowDays, skipDays, lastDay: settledThrough }), settledThrough, dataThrough: status.lastDay }
    const to = w.after?.to ?? w.before.to
    const sideOf = (day: string) => (day >= w.before.from && day <= w.before.to ? 'before' : w.after && day >= w.after.from && day <= w.after.to ? 'after' : null)

    // Marking outages, from all learners whatever the segment: left out of both windows unless asked
    const markingRows = (await db
      .from(TABLE)
      .where('definition_version', DEFINITION_VERSION)
      .where('segment', 'all')
      .whereIn('metric', ['sq_marking_failed_share', 'wq_marking_failed_share'])
      .where('day', '>=', w.before.from)
      .where('day', '<=', to)
      .select(db.raw('DATE_FORMAT(day, "%Y-%m-%d") AS day'), 'metric', 'num', 'den')) as Record<string, unknown>[]
    const outageList = outageDays(markingRows.map((r) => ({ day: String(r.day), metric: String(r.metric), num: n(r.num), den: n(r.den) })))
      .filter((d) => sideOf(d.day))
      .map((d) => ({ ...d, side: sideOf(d.day)!, unmarked: Math.round(d.sqFailed + d.wqFailed) }))
    const excluded = new Set(outages === 'exclude' ? outageList.map((d) => d.day) : [])
    const afterDays = w.after ? w.after.days - outageList.filter((d) => d.side === 'after' && excluded.has(d.day)).length : 0

    const rows = (await db
      .from(TABLE)
      .where('definition_version', DEFINITION_VERSION)
      .where('segment', segment)
      .where('day', '>=', w.before.from)
      .where('day', '<=', to)
      .select(db.raw('DATE_FORMAT(day, "%Y-%m-%d") AS day'), 'metric', 'num', 'den', 'hist', 'basis')) as Record<string, unknown>[]
    const byMetric = new Map<string, { before: MetricRow[]; after: MetricRow[] }>()
    for (const r of rows) {
      const day = String(r.day)
      if (excluded.has(day)) continue
      const row: MetricRow = {
        day,
        metric: String(r.metric),
        segment,
        num: n(r.num),
        den: n(r.den),
        hist: r.hist === null || r.hist === undefined ? null : ((typeof r.hist === 'string' ? JSON.parse(r.hist) : r.hist) as number[]),
        basis: (r.basis as MetricRow['basis']) ?? null,
      }
      const side = sideOf(day)
      if (!side) continue
      if (!byMetric.has(row.metric)) byMetric.set(row.metric, { before: [], after: [] })
      byMetric.get(row.metric)![side].push(row)
    }

    const { sameQuizzes, quizMix } = segment === 'all' && w.after ? await this.byQuiz(w as typeof w & { after: NonNullable<typeof w.after> }, excluded, afterDays, byMetric) : { sameQuizzes: new Map(), quizMix: null }

    const expected = new Map((release.expects ?? []).map((e) => [e.metric, e.direction]))
    const metrics = METRICS.filter((d) => includeCost || d.source !== 'bills')
      .filter((d) => byMetric.has(d.key))
      .map((d) => {
        const sides = byMetric.get(d.key)!
        return {
          key: d.key,
          label: d.label,
          kind: d.kind,
          source: d.source,
          unit: d.unit,
          better: d.better,
          phases: d.phases,
          how: d.how,
          expected: expected.get(d.key) ?? null,
          ...compareWindows(d, sides.before, sides.after, afterDays),
          sameQuizzes: sameQuizzes.get(d.key) ?? null,
        }
      })
    // Segments worth offering: those with answers or app events across the two windows (quizzes are listed in quizMix)
    const segments = (await db
      .from(TABLE)
      .where('definition_version', DEFINITION_VERSION)
      .whereIn('metric', ['sq_answers', 'wq_answers', 'ev_sq_shown', 'ev_wq_shown'])
      .whereNot('segment', 'like', `${QUIZ_SEGMENT}%`)
      .where('day', '>=', w.before.from)
      .where('day', '<=', to)
      .groupBy('segment')
      .select('segment', db.raw('SUM(num) AS n'))
      .orderByRaw('SUM(num) DESC')
      .limit(30)) as { segment: string; n: unknown }[]
    const quizId = quizOfSegment(segment)
    const names = quizId === null ? null : await quizAnalytics.quizNames([quizId])
    const quizName = quizId === null ? null : (names?.get(quizId) ?? null)
    return {
      release,
      segment,
      quizName,
      windows: w,
      outages: { excluded: outages === 'exclude', days: outageList },
      metrics,
      quizMix,
      segments: segments.map((s) => ({ segment: String(s.segment), answers: n(s.n) })),
    }
  }

  /**
   * The per-quiz side of the before/after view (all learners): every answer and attempt rate
   * and distribution compared on the same quizzes (compareSameQuizzes), and which quizzes the
   * answers were on in each window. Quiz rows are summed in SQL; outage days are left out.
   */
  private async byQuiz(
    w: { before: { from: string; to: string }; after: { from: string; to: string } },
    excluded: Set<string>,
    afterDays: number,
    whole: Map<string, { before: MetricRow[]; after: MetricRow[] }>
  ) {
    const perQuiz = METRICS.filter((d) => (d.source === 'answers' || d.source === 'attempts') && d.kind !== 'cost')
    const query = db
      .from(TABLE)
      .where('definition_version', DEFINITION_VERSION)
      .whereIn(
        'metric',
        perQuiz.map((d) => d.key)
      )
      .where('segment', 'like', `${QUIZ_SEGMENT}%`)
      .where((q) => q.whereBetween('day', [w.before.from, w.before.to]).orWhereBetween('day', [w.after.from, w.after.to]))
    if (excluded.size) query.whereNotIn('day', [...excluded])
    const agg = (await query
      .groupByRaw('metric, segment, side')
      .select('metric', 'segment', db.raw(`CASE WHEN day <= ? THEN 'before' ELSE 'after' END AS side`, [w.before.to]), db.raw('SUM(num) AS num'), db.raw('SUM(den) AS den'))) as Record<string, unknown>[]

    const sides = new Map<string, { before: QuizTotals[]; after: QuizTotals[] }>()
    for (const r of agg) {
      const quizId = quizOfSegment(String(r.segment))
      if (quizId === null) continue
      const key = String(r.metric)
      if (!sides.has(key)) sides.set(key, { before: [], after: [] })
      sides.get(key)![r.side === 'before' ? 'before' : 'after'].push({ quizId, num: n(r.num), den: n(r.den) })
    }

    const sameQuizzes = new Map<string, ReturnType<typeof compareSameQuizzes>>()
    for (const d of perQuiz) {
      const s = sides.get(d.key)
      if (!s || (d.kind !== 'rate' && d.kind !== 'distribution')) continue
      let spread: { before: number; after: number } | undefined
      const all = whole.get(d.key)
      if (d.kind === 'distribution' && d.edges && all) {
        const hb = combine(d, all.before).hist
        const ha = combine(d, all.after).hist
        if (hb && ha) spread = { before: histVariance(hb, d.edges), after: histVariance(ha, d.edges) }
      }
      sameQuizzes.set(d.key, compareSameQuizzes(d, s.before, s.after, afterDays, spread))
    }

    // Which quizzes the Speaking and Writing answers were on
    const answers = new Map<number, { before: number; after: number }>()
    for (const key of ['sq_answers', 'wq_answers']) {
      for (const side of ['before', 'after'] as const) {
        for (const t of sides.get(key)?.[side] ?? []) {
          const cur = answers.get(t.quizId) ?? { before: 0, after: 0 }
          cur[side] += t.num
          answers.set(t.quizId, cur)
        }
      }
    }
    const total = { before: 0, after: 0 }
    for (const v of answers.values()) {
      total.before += v.before
      total.after += v.after
    }
    if (!total.before && !total.after) return { sameQuizzes, quizMix: null }
    const entries = [...answers.entries()]
    const topAfter = [...entries].sort((x, y) => y[1].after - x[1].after).slice(0, 8)
    const topBefore = [...entries].sort((x, y) => y[1].before - x[1].before).slice(0, 4)
    const shown = [...new Map([...topAfter, ...topBefore]).entries()].sort((x, y) => y[1].after - x[1].after || y[1].before - x[1].before)
    const names = await quizAnalytics.quizNames(shown.map(([id]) => id))
    const share = (v: number, of: number) => (of > 0 ? v / of : null)
    const newAfter = entries.filter(([, v]) => v.before < MIN_QUIZ_SAMPLE).reduce((s, [, v]) => s + v.after, 0)
    return {
      sameQuizzes,
      quizMix: {
        answers: total,
        quizzes: { before: entries.filter(([, v]) => v.before > 0).length, after: entries.filter(([, v]) => v.after > 0).length },
        /** After-window answers on quizzes that had fewer than MIN_QUIZ_SAMPLE answers before: not comparable. */
        afterOnNewQuizzes: share(newAfter, total.after),
        top: shown.map(([quizId, v]) => ({
          quizId,
          name: names.get(quizId) ?? null,
          before: v.before,
          after: v.after,
          beforeShare: share(v.before, total.before),
          afterShare: share(v.after, total.after),
        })),
      },
    }
  }

  /** Segments a metric has rows for in a window (device:web, os:ios, …), most answers first. */
  async segments(metric: string, from: string, to: string) {
    const rows = await db
      .from(TABLE)
      .where('definition_version', DEFINITION_VERSION)
      .where('metric', metric)
      .whereNot('segment', 'like', `${QUIZ_SEGMENT}%`)
      .where('day', '>=', from)
      .where('day', '<=', to)
      .groupBy('segment')
      .select('segment', db.raw('SUM(den) AS den'), db.raw('SUM(num) AS num'))
      // counts keep their size in num, the rest in den
      .orderByRaw('SUM(den) DESC, SUM(num) DESC')
      .limit(50)
    return rows.map((r: Record<string, unknown>) => ({ segment: String(r.segment), den: n(r.den), num: n(r.num) }))
  }
}

export default new QuizMetricsStore()
