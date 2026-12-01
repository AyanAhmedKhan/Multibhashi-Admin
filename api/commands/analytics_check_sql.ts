import { BaseCommand, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'

/**
 * Checks every BigQuery statement the console sends, against the real tables, without running
 * any of it. It drives the real code paths through a dry-run warehouse: each Insights tab
 * (every funnel, breakdown and drop-off step), the weekly digest, the nightly models, the
 * deletion of a learner (count and delete), and the BigQuery side of the parity check. Dry runs
 * are free, change nothing and read no table data. The unit tests use a fake BigQuery and can't
 * catch SQL that BigQuery itself refuses, such as a reserved word used as a column alias.
 *
 *   node ace analytics:check-sql              # after a deploy, or after changing any SQL
 *   node ace analytics:check-sql --verbose    # list every statement, not only the failures
 *
 * The facts export isn't covered: its MERGE reads a staging table that exists only during an
 * export. `analytics:export-facts --from <day> --to <day>` checks it for real.
 */
export default class AnalyticsCheckSql extends BaseCommand {
  static commandName = 'analytics:check-sql'
  static description = 'Dry-run every product analytics BigQuery statement against the real tables (free, runs nothing)'
  static options: CommandOptions = { startApp: true }

  @flags.string({ description: 'The IST day the checks use as "yesterday", YYYY-MM-DD (default: yesterday)' })
  declare date?: string

  @flags.boolean({ description: 'List every statement, not only the failures' })
  declare verbose?: boolean

  async run() {
    const { readWarehouseConfig } = await import('#services/product_analytics/config')
    const { dryRunWarehouse, refsOf } = await import('#services/product_analytics/warehouse')
    const { ProductInsights } = await import('#services/product_analytics/insights')
    const { BREAKDOWNS } = await import('#services/product_analytics/insights_sql')
    const { FUNNELS } = await import('#services/product_analytics/catalog')
    const { runModels, yesterdayIst } = await import('#services/product_analytics/models')
    const { digestData, lastFullWeek } = await import('#services/product_analytics/digest')
    const { forgetLearner } = await import('#services/product_analytics/forget')
    const { readBigQuery } = await import('#services/product_analytics/parity')
    const { istDayLabel, istDayOf } = await import('#helpers/ist')

    const config = await readWarehouseConfig()
    if (!config.connected) {
      this.logger.error(config.problem ?? `Product analytics is not configured: set ${config.missing.join(', ')}`)
      this.exitCode = 1
      return
    }
    const day = this.date ?? yesterdayIst()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      this.logger.error('--date must be YYYY-MM-DD')
      this.exitCode = 1
      return
    }
    const today = istDayLabel(istDayOf(Date.now()))
    const warehouse = await dryRunWarehouse(config)
    const refs = refsOf(config)
    const insights = new ProductInsights({ config, warehouse, today: () => day })
    const range = insights.range(28)

    const sections: { name: string; from: number; to: number; stopped: string | null }[] = []
    const section = async (name: string, body: () => Promise<unknown>) => {
      const from = warehouse.records.length
      let stopped: string | null = null
      try {
        await body()
      } catch (error) {
        stopped = String((error as Error)?.message ?? error).slice(0, 300)
      }
      sections.push({ name, from, to: warehouse.records.length, stopped })
    }

    await section('Insights: status and Health freshness', () => insights.status())
    await section('Insights: Overview', () => insights.overview(range))
    await section('Insights: Devices', () => insights.devices(range))
    await section('Insights: Screens', () => insights.screens(range))
    await section('Insights: Features', () => insights.features(range))
    await section('Insights: Funnels', async () => {
      await insights.funnels(range)
      for (const breakdown of BREAKDOWNS) await insights.funnels(range, breakdown)
      for (const funnel of FUNNELS) await insights.funnels(range, null, funnel.key)
    })
    await section('Insights: drop-offs (with the learner list)', async () => {
      for (const funnel of FUNNELS) {
        for (let step = 1; step < funnel.steps.length; step++) await insights.dropoffs(range, funnel.key, step, true)
      }
    })
    await section('Insights: Retention', async () => {
      await insights.retention(range, {})
      await insights.retention(range, { basis: 'signup', channel: 'organic', feature: 'quiz' })
    })
    await section('Insights: Health', () => insights.health(range))
    await section('Weekly digest', async () => {
      insights.clearCache()
      await digestData(insights, lastFullWeek(today), null)
    })
    await section(`Models for ${day}`, () => runModels({ date: day, warehouse, refs }))
    await section('Deletion of a learner (count, then delete)', async () => {
      await forgetLearner({ kind: 'appspot', id: '000000000000000000000000' }, { warehouse, refs, dryRun: true })
      await forgetLearner({ kind: 'td', id: 1 }, { warehouse, refs, dryRun: false })
    })
    await section('Parity: the BigQuery side', () => readBigQuery({ from: range.from, to: day }, warehouse, refs))

    const firstLine = (sql: string) =>
      sql
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith('--'))
        ?.slice(0, 140) ?? ''
    let failed = 0
    let bytes = 0
    for (const s of sections) {
      const records = warehouse.records.slice(s.from, s.to)
      const bad = records.filter((r) => r.error)
      failed += bad.length + (s.stopped ? 1 : 0)
      bytes += records.reduce((n, r) => n + (r.bytes ?? 0), 0)
      const line = `${s.name}: ${records.length} statement${records.length === 1 ? '' : 's'}`
      if (bad.length || s.stopped) this.logger.error(`${line}, ${bad.length} refused${s.stopped ? ', and the code stopped' : ''}`)
      else this.logger.success(line)
      for (const r of bad) this.logger.log(`    ${r.error}\n      in: ${firstLine(r.sql)}`)
      if (s.stopped) this.logger.log(`    stopped: ${s.stopped}`)
      if (this.verbose) for (const r of records.filter((x) => !x.error)) this.logger.log(`    ok  ${firstLine(r.sql)}`)
    }
    const total = warehouse.records.length
    this.logger.info(`${total} statements checked against ${config.project}.${config.dataset}; together they would scan ${(bytes / 1e9).toFixed(2)} GB.`)
    if (failed) {
      this.logger.error(`${failed} problem${failed === 1 ? '' : 's'}: fix them before the nightly run or a page hits them.`)
      this.exitCode = 1
    } else {
      this.logger.success('BigQuery accepts every statement.')
    }
  }
}
