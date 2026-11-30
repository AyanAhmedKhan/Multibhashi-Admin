import { BaseCommand, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'

/**
 * Posts an ntfy alert once when quiz marking is failing on 15 %+ of the last 30 minutes'
 * answers, and once when it recovers. Every 10 minutes, e.g.:
 *   *\/10 * * * * cd /opt/multibhashi-admin && docker compose -p multibhashi-admin -f deploy/docker-compose.yml exec -T admin-api node ace quiz:outage-alert >> /var/log/mb-admin-quiz-outage.log 2>&1
 */
export default class QuizOutageAlertCommand extends BaseCommand {
  static commandName = 'quiz:outage-alert'
  static description =
    'Alert (ntfy) once when quiz marking fails on 15%+ of the last 30 minutes of answers, and on recovery'
  static options: CommandOptions = { startApp: true }

  @flags.boolean({ description: 'Count and print, send nothing' })
  declare dryRun?: boolean

  async run() {
    const { default: alert } = await import('#services/analytics/quiz_outage_alert')
    const r = await alert.run({ dryRun: this.dryRun })
    if (r.skipped === 'locked') {
      this.logger.warning('another quiz:outage-alert run holds the lock: nothing sent')
      return
    }
    const pct = r.answers ? Math.round((r.failed / r.answers) * 100) : 0
    this.logger.info(
      `last 30 min: ${r.failed}/${r.answers} answers not marked (${pct}%); outage open: ${r.open}`
    )
    if (r.skipped === 'no_topic')
      this.logger.warning(
        `${r.kind} due, but QUIZ_ALERT_NTFY_TOPIC is not set: nothing sent or recorded`
      )
    else if (r.kind) this.logger.warning(`${r.dryRun ? 'would send' : 'sent'}: ${r.kind}`)
  }
}
