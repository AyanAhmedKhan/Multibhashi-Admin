import { BaseCommand, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'

/**
 * Estimates today's quiz AI spend and posts an ntfy alert once when it passes the daily
 * threshold (QUIZ_SPEND_ALERT_INR, default ₹3,500), or is on course to. Hourly, e.g.:
 *   5 * * * * cd /opt/multibhashi-admin && docker compose -p multibhashi-admin -f deploy/docker-compose.yml exec -T admin-api node ace quiz:spend-alert >> /var/log/mb-admin-quiz-spend.log 2>&1
 */
export default class QuizSpendAlertCommand extends BaseCommand {
  static commandName = 'quiz:spend-alert'
  static description = "Estimate today's quiz AI spend and alert (ntfy) once when it passes the daily threshold"
  static options: CommandOptions = { startApp: true }

  @flags.boolean({ description: 'Estimate and print, send nothing' })
  declare dryRun?: boolean

  @flags.number({ description: 'Threshold in ₹ for this run (default: QUIZ_SPEND_ALERT_INR or 3500)' })
  declare threshold?: number

  async run() {
    const { default: alert } = await import('#services/analytics/quiz_spend_alert')
    const r = await alert.run({ dryRun: this.dryRun, thresholdInr: this.threshold })
    const inr = (v: number | null) => (v === null ? '—' : `₹${Math.round(v).toLocaleString('en-IN')}`)
    this.logger.info(
      `${r.day}: ${r.sqAnswers} Speaking / ${r.markedAnswers} marked answers so far → ${inr(r.totalInr)} (speech ${inr(r.speechInr)} at ₹${r.speechPerSq.toFixed(3)}, marking ${inr(r.markingInr)} at ₹${r.markingPerMarked.toFixed(3)}); projected ${inr(r.projectedInr)}; threshold ${inr(r.thresholdInr)}`
    )
    if (r.due.length) this.logger.warning(`${r.dryRun ? 'would alert' : 'alerted'}: ${r.due.join(', ')}`)
  }
}
