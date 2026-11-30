import db from '@adonisjs/lucid/services/db'
import env from '#start/env'
import quizAnalytics from '#services/analytics/quiz_analytics'
import auditService from '#services/audit_service'

/**
 * A marking outage, caught while it happens (the quiz plan: "more we can do", item 2). Ten
 * outages between 10 Oct and 25 Nov 2026 marked 22-82 % of answers as failed and were only
 * found days later. Every 10 minutes this reads the Speaking and Writing answers saved in the
 * last 30 minutes; when marking failed on at least 15 % of the non-empty ones (and there are
 * enough answers to tell), it posts to ntfy. One alert per outage: nothing more is sent until
 * a run finds the failure rate back under half the threshold, which posts "recovered".
 */

export const OUTAGE_ALERT = { windowMin: 30, minAnswers: 50, failedShare: 0.15 }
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

class QuizOutageAlert {
  /** Whether the last alert recorded is an open outage (no "recovered" after it). */
  async isOpen() {
    const last = (await db
      .from('console_audit_logs')
      .where('action', AUDIT_ACTION)
      .where('target_type', 'quiz_outage')
      .orderBy('id', 'desc')
      .first()) as { target_id?: string } | undefined
    return !!last && String(last.target_id ?? '').startsWith('outage:')
  }

  async counts(sinceMs: number): Promise<WindowCounts> {
    const { rows } = await quizAnalytics.answersSince(sinceMs)
    let answers = 0
    let failed = 0
    for (const a of rows) {
      if ((a.endMs ?? a.startMs ?? 0) < sinceMs || a.words <= 0) continue
      answers++
      if (a.failed) failed++
    }
    return { answers, failed }
  }

  async notify(title: string, body: string, priority: string) {
    const topic = env.get('QUIZ_ALERT_NTFY_TOPIC')
    if (!topic) return false
    const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers: { Title: title, Priority: priority, Tags: 'rotating_light' },
      body,
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) throw new Error(`ntfy answered ${res.status}`)
    return true
  }

  async run({ dryRun = false, now = Date.now() }: { dryRun?: boolean; now?: number } = {}) {
    const sinceMs = now - OUTAGE_ALERT.windowMin * 60_000
    const [c, open] = await Promise.all([this.counts(sinceMs), this.isOpen()])
    const kind = outageTransition(c, open)
    let delivered = false
    if (kind && !dryRun) {
      const text = outageText(kind, c, OUTAGE_ALERT.windowMin)
      delivered = await this.notify(text.title, text.body, kind === 'outage' ? 'urgent' : 'default')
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
    return { ...c, open, kind, delivered, dryRun }
  }
}

export default new QuizOutageAlert()
