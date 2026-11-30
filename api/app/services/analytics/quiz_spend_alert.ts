import db from '@adonisjs/lucid/services/db'
import env from '#start/env'
import { DAY_MS, istDayLabel, istDayOf, istDayStart } from '#helpers/ist'
import quizAnalytics from '#services/analytics/quiz_analytics'
import auditService from '#services/audit_service'
import { ntfyConfigured, postNtfy } from '#services/analytics/ntfy'
import { withJobLock } from '#services/analytics/job_lock'

/**
 * Hourly guard on quiz AI spend (the quiz plan, step A: a daily alert at ₹3,500, about 1.5×
 * the late-November rate). The provider bills arrive a day late, so today's spend is
 * estimated: today's Speaking and marked answers so far × the recent settled ₹ per answer.
 * Two alerts a day at most, each sent once: "spent" when today's estimate passes the threshold,
 * and "on course" when, after 10:00 IST, the day's projection does.
 */

export const DEFAULT_THRESHOLD_INR = 3500
/** Used when no settled cost days exist yet (late-Nov 2026 rates, docs/QUIZ_OBSERVABILITY.md §4). */
export const FALLBACK_RATES = { speechPerSq: 0.55, markingPerMarked: 0.16 }
/** Settled cost days the unit rates are averaged over, and the answers a day needs to count. */
const RATE_DAYS = 7
const MIN_RATE_ANSWERS = 200
/** A projection is only trusted after this much of the IST day. */
const PROJECT_AFTER_MS = 10 * 3_600_000
const AUDIT_ACTION = 'analytics.quiz_spend.alerted'

export interface SpendInput {
  sqAnswers: number
  markedAnswers: number
  speechPerSq: number | null
  markingPerMarked: number | null
}

/** Today's spend so far. Pure. */
export function estimateSpend(input: SpendInput) {
  const speechPerSq = input.speechPerSq ?? FALLBACK_RATES.speechPerSq
  const markingPerMarked = input.markingPerMarked ?? FALLBACK_RATES.markingPerMarked
  const speechInr = input.sqAnswers * speechPerSq
  const markingInr = input.markedAnswers * markingPerMarked
  return { speechInr, markingInr, totalInr: speechInr + markingInr, speechPerSq, markingPerMarked }
}

/**
 * The whole day's spend at today's pace, or null before PROJECT_AFTER_MS. Pure. A straight
 * line over-states a day whose evening is quiet, which suits an early warning.
 */
export function projectDay(totalSoFar: number, msIntoDay: number) {
  if (msIntoDay < PROJECT_AFTER_MS) return null
  return (totalSoFar * DAY_MS) / Math.min(DAY_MS, msIntoDay)
}

export type AlertKind = 'spent' | 'on_course'

/** Which alerts are due, given what was already sent today. Pure. */
export function dueAlerts(opts: {
  totalInr: number
  projectedInr: number | null
  thresholdInr: number
  sent: Set<AlertKind>
}): AlertKind[] {
  const due: AlertKind[] = []
  if (opts.totalInr >= opts.thresholdInr && !opts.sent.has('spent')) due.push('spent')
  else if (
    opts.totalInr < opts.thresholdInr &&
    opts.projectedInr !== null &&
    opts.projectedInr >= opts.thresholdInr &&
    !opts.sent.has('on_course') &&
    !opts.sent.has('spent')
  )
    due.push('on_course')
  return due
}

const inr = (v: number) => `₹${Math.round(v).toLocaleString('en-IN')}`

export function alertText(
  kind: AlertKind,
  s: {
    totalInr: number
    projectedInr: number | null
    thresholdInr: number
    sqAnswers: number
    markedAnswers: number
    day: string
  }
) {
  const head =
    kind === 'spent'
      ? `Quiz AI spend passed ${inr(s.thresholdInr)} today`
      : `Quiz AI spend is on course for ${inr(s.projectedInr ?? 0)} today`
  const body = [
    `${s.day} (IST), estimated so far: ${inr(s.totalInr)} from ${s.sqAnswers.toLocaleString('en-IN')} Speaking answers and ${s.markedAnswers.toLocaleString('en-IN')} marked answers.`,
    "Estimated from today's answers × the last week's settled ₹ per answer; the bills arrive tomorrow.",
    'Look for a bulk assignment or unusual traffic in Admin → Insights → Quizzes.',
  ].join('\n')
  return { title: head, body }
}

class QuizSpendAlert {
  /** The last RATE_DAYS settled cost days' ₹ per Speaking answer and per marked answer. */
  async recentRates(today: string) {
    const rows = (await db
      .from('console_quiz_daily_metrics')
      .where('segment', 'all')
      .whereIn('metric', ['cost_speech_per_sq_inr', 'cost_marking_per_answer_inr'])
      .whereIn('basis', ['actual', 'usage'])
      .where('day', '<', today)
      .orderBy('day', 'desc')
      .limit(RATE_DAYS * 2)
      .select('metric', 'num', 'den')) as { metric: string; num: unknown; den: unknown }[]
    // Days with few answers give wild rates (a day's fixed spend over a handful of answers)
    const rate = (metric: string) => {
      const r = rows.filter((x) => x.metric === metric && Number(x.den ?? 0) >= MIN_RATE_ANSWERS)
      const num = r.reduce((s, x) => s + Number(x.num ?? 0), 0)
      const den = r.reduce((s, x) => s + Number(x.den ?? 0), 0)
      return den > 0 ? num / den : null
    }
    return {
      speechPerSq: rate('cost_speech_per_sq_inr'),
      markingPerMarked: rate('cost_marking_per_answer_inr'),
    }
  }

  /** Today's Speaking answers and non-empty (marked) Speaking + Writing answers so far. */
  async todaysAnswers(day: number) {
    const label = istDayLabel(day)
    const { rows } = await quizAnalytics.answersBetween(day, day + 1)
    let sqAnswers = 0
    let markedAnswers = 0
    for (const a of rows) {
      if (a.day !== label) continue
      if (a.type === 'SQ') sqAnswers++
      if (a.words > 0) markedAnswers++
    }
    return { sqAnswers, markedAnswers }
  }

  async sentToday(label: string) {
    const rows = (await db
      .from('console_audit_logs')
      .where('action', AUDIT_ACTION)
      .where('target_type', 'quiz_spend')
      .where('target_id', 'like', `${label}:%`)
      .select('target_id')) as { target_id: string }[]
    return new Set(rows.map((r) => r.target_id.split(':')[1] as AlertKind))
  }

  notify(title: string, body: string) {
    return postNtfy({ title, message: body, priority: 4, tags: ['moneybag'] })
  }

  /**
   * One check. A real run holds the job lock (an overlapping run sends nothing) and records an
   * alert only once it is delivered: with no topic set nothing is sent or recorded, so the day's
   * alert still goes out once a topic is configured.
   */
  async run(opts: { dryRun?: boolean; thresholdInr?: number; now?: number } = {}) {
    if (opts.dryRun) return { ...(await this.check(opts)), skipped: null }
    const locked = await withJobLock('mb_admin_quiz_spend_alert', () => this.check(opts))
    if (!locked.ran)
      return {
        skipped: 'locked' as const,
        dryRun: false,
        due: [] as AlertKind[],
        delivered: [] as AlertKind[],
      }
    return {
      ...locked.value,
      skipped: !ntfyConfigured() && locked.value.due.length ? ('no_topic' as const) : null,
    }
  }

  async check({
    dryRun = false,
    thresholdInr,
    now = Date.now(),
  }: { dryRun?: boolean; thresholdInr?: number; now?: number } = {}) {
    const day = istDayOf(now)
    const label = istDayLabel(day)
    const threshold = thresholdInr ?? env.get('QUIZ_SPEND_ALERT_INR') ?? DEFAULT_THRESHOLD_INR
    const [counts, rates, sent] = await Promise.all([
      this.todaysAnswers(day),
      this.recentRates(label),
      this.sentToday(label),
    ])
    const spend = estimateSpend({ ...counts, ...rates })
    const projectedInr = projectDay(spend.totalInr, now - istDayStart(day))
    const due = dueAlerts({ totalInr: spend.totalInr, projectedInr, thresholdInr: threshold, sent })
    const delivered: AlertKind[] = []
    for (const kind of due) {
      const text = alertText(kind, {
        totalInr: spend.totalInr,
        projectedInr,
        thresholdInr: threshold,
        ...counts,
        day: label,
      })
      if (dryRun || !ntfyConfigured()) continue
      const ok = await this.notify(text.title, text.body)
      await auditService.record({
        actorEmail: 'quiz:spend-alert',
        action: AUDIT_ACTION,
        targetType: 'quiz_spend',
        targetId: `${label}:${kind}`,
        metadata: {
          totalInr: Math.round(spend.totalInr),
          projectedInr: projectedInr === null ? null : Math.round(projectedInr),
          thresholdInr: threshold,
          channel: ok ? 'ntfy' : 'none',
        },
      })
      delivered.push(kind)
    }
    return {
      day: label,
      thresholdInr: threshold,
      ...counts,
      ...spend,
      projectedInr,
      due,
      delivered,
      dryRun,
    }
  }
}

export default new QuizSpendAlert()
