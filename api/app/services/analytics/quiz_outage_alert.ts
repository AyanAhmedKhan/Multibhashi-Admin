import db from '@adonisjs/lucid/services/db'
import quizAnalytics from '#services/analytics/quiz_analytics'
import type { AnswerRow } from '#services/analytics/quiz_analytics'
import auditService from '#services/audit_service'
import { ntfyConfigured, postNtfy } from '#services/analytics/ntfy'
import { withJobLock } from '#services/analytics/job_lock'

/**
 * A marking outage, caught while it happens (the quiz plan: "more we can do", item 2). Ten
 * outages between 10 Oct and 25 Nov 2026 marked 22-82 % of answers as failed and were only
 * found days later. Every 10 minutes this reads the Speaking and Writing answers saved in the
 * last 30 minutes (by the server's created_at, never the phone's clock); when marking failed on
 * at least 15 % of them (and there are enough answers to tell), it posts to ntfy. One alert per
 * outage: nothing more is sent until a run finds the failure rate back under half the
 * threshold, which posts "recovered". An outage still open after 6 hours lapses (traffic can
 * fall too low to ever show recovery, after school), so a later outage, or one still going,
 * alerts again.
 */

export const OUTAGE_ALERT = { windowMin: 30, minAnswers: 50, failedShare: 0.15, openMaxHours: 6 }
const AUDIT_ACTION = 'analytics.quiz_outage.alerted'

export interface WindowCounts {
  answers: number
  failed: number
}

/** 'outage' | 'recovered' | null, given the window and whether an outage is open. Pure. */
export function outageTransition(
  c: WindowCounts,
  open: boolean,
  opts = OUTAGE_ALERT
): 'outage' | 'recovered' | null {
  if (c.answers < opts.minAnswers) return null
  const share = c.failed / c.answers
  if (!open && share >= opts.failedShare) return 'outage'
  if (open && share < opts.failedShare / 2) return 'recovered'
  return null
}

/** Whether the latest alert row is an outage still open at `now` (younger than openMaxHours). Pure. */
export function outageOpen(
  last: { targetId: string | null; createdMs: number | null } | null,
  now: number,
  opts = OUTAGE_ALERT
) {
  if (!last || !last.targetId || !last.targetId.startsWith('outage:')) return false
  if (last.createdMs === null || !Number.isFinite(last.createdMs)) return false
  return now - last.createdMs < opts.openMaxHours * 3_600_000
}

/** Answers that count: any with words, and any whose marking failed (even with none). Pure. */
export function windowCounts(rows: Pick<AnswerRow, 'words' | 'failed'>[]): WindowCounts {
  let answers = 0
  let failed = 0
  for (const a of rows) {
    if (!(a.words > 0) && !a.failed) continue
    answers++
    if (a.failed) failed++
  }
  return { answers, failed }
}

export function outageText(kind: 'outage' | 'recovered', c: WindowCounts, windowMin: number) {
  const pct = c.answers ? Math.round((c.failed / c.answers) * 100) : 0
  if (kind === 'outage') {
    return {
      title: `Quiz marking failing: ${pct}% in the last ${windowMin} min`,
      body: [
        `${c.failed} of ${c.answers} Speaking and Writing answers saved in the last ${windowMin} minutes were not marked.`,
        'Likely causes: the OpenAI or Google quota or an outage, or the marking server. Learners see "Marking is busy".',
        'Failed answers can be re-marked later with node ace quiz:remark-failed on the quiz server.',
      ].join('\n'),
    }
  }
  return {
    title: 'Quiz marking recovered',
    body: `Marking failed on ${pct}% of ${c.answers} answers in the last ${windowMin} minutes.`,
  }
}

const toMs = (value: unknown): number | null => {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'string' || typeof value === 'number') {
    const ms = new Date(value).getTime()
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

class QuizOutageAlert {
  async lastAlert() {
    const row = (await db
      .from('console_audit_logs')
      .where('action', AUDIT_ACTION)
      .where('target_type', 'quiz_outage')
      .orderBy('id', 'desc')
      .select('target_id', 'created_at')
      .first()) as { target_id?: unknown; created_at?: unknown } | null | undefined
    if (!row) return null
    return {
      targetId: typeof row.target_id === 'string' ? row.target_id : null,
      createdMs: toMs(row.created_at),
    }
  }

  async counts(sinceMs: number): Promise<WindowCounts> {
    const { rows } = await quizAnalytics.answersSince(sinceMs)
    return windowCounts(rows)
  }

  /**
   * One check. A real run holds the job lock (an overlapping run returns skipped: 'locked') and
   * records an alert only once it is delivered: with no topic set nothing is recorded, so the
   * outage still alerts once a topic is configured.
   */
  async run({ dryRun = false, now = Date.now() }: { dryRun?: boolean; now?: number } = {}) {
    if (dryRun) return this.check({ dryRun, now })
    const locked = await withJobLock('mb_admin_quiz_outage_alert', () =>
      this.check({ dryRun, now })
    )
    return locked.ran
      ? locked.value
      : {
          answers: 0,
          failed: 0,
          open: false,
          kind: null,
          delivered: false,
          dryRun,
          skipped: 'locked' as const,
        }
  }

  async check({ dryRun, now }: { dryRun: boolean; now: number }) {
    const sinceMs = now - OUTAGE_ALERT.windowMin * 60_000
    const [c, last] = await Promise.all([this.counts(sinceMs), this.lastAlert()])
    const open = outageOpen(last, now)
    const kind = outageTransition(c, open)
    let delivered = false
    if (kind && !dryRun) {
      if (!ntfyConfigured())
        return { ...c, open, kind, delivered, dryRun, skipped: 'no_topic' as const }
      const text = outageText(kind, c, OUTAGE_ALERT.windowMin)
      // ntfy first: when it fails the run throws before anything is recorded, and the next run tries again
      delivered = await postNtfy({
        title: text.title,
        message: text.body,
        priority: kind === 'outage' ? 5 : 3,
        tags: [kind === 'outage' ? 'rotating_light' : 'white_check_mark'],
      })
      await auditService.record({
        actorEmail: 'quiz:outage-alert',
        action: AUDIT_ACTION,
        targetType: 'quiz_outage',
        targetId: `${kind}:${new Date(now).toISOString().slice(0, 16)}`,
        metadata: {
          answers: c.answers,
          failed: c.failed,
          windowMin: OUTAGE_ALERT.windowMin,
          channel: delivered ? 'ntfy' : 'none',
        },
      })
    }
    return { ...c, open, kind, delivered, dryRun, skipped: null }
  }
}

export default new QuizOutageAlert()
