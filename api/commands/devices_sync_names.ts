import { readFile } from 'node:fs/promises'
import { BaseCommand, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'

/**
 * Loads Google Play's public supported devices list (model code → brand and marketing name) into
 * console_device_names (design/device-insights §7.5), for the Devices tab and the learner
 * profile. Public data, no key needed. Idempotent: upserts every model. Run at deploy and weekly
 * from the host crontab (docs/PRODUCT_ANALYTICS.md §5):
 *
 *   node ace devices:sync-names                    # download and load
 *   node ace devices:sync-names --file list.csv    # load a copy already downloaded
 */
export default class DevicesSyncNames extends BaseCommand {
  static commandName = 'devices:sync-names'
  static description = "Load Google Play's supported devices list (phone model names) into console_device_names"
  static options: CommandOptions = { startApp: true }

  @flags.string({ description: 'Read this copy of supported_devices.csv instead of downloading it' })
  declare file?: string

  async run() {
    const { SUPPORTED_DEVICES_URL, TABLE, parseSupportedDevicesCsv, saveDeviceNames } = await import('#services/device_names')
    const { tableExists } = await import('#helpers/schema')
    if (!(await tableExists(TABLE))) {
      this.logger.error(`${TABLE} does not exist: run node ace migration:run first`)
      this.exitCode = 1
      return
    }
    let buf: Buffer
    try {
      if (this.file) {
        buf = await readFile(this.file)
      } else {
        const res = await fetch(SUPPORTED_DEVICES_URL, { signal: AbortSignal.timeout(120_000) })
        if (!res.ok) throw new Error(`HTTP ${res.status} from ${SUPPORTED_DEVICES_URL}`)
        buf = Buffer.from(await res.arrayBuffer())
      }
    } catch (error) {
      this.logger.error(`Could not read the list: ${String((error as Error)?.message ?? error).slice(0, 300)}`)
      this.exitCode = 1
      return
    }
    let rows
    try {
      rows = parseSupportedDevicesCsv(buf)
    } catch (error) {
      this.logger.error(String((error as Error)?.message ?? error))
      this.exitCode = 1
      return
    }
    if (rows.length < 1000) {
      this.logger.error(`Only ${rows.length} models in the list: refusing to load what looks like a broken download`)
      this.exitCode = 1
      return
    }
    const { before, after } = await saveDeviceNames(rows)
    this.logger.success(`${rows.length} models loaded from ${this.file ?? 'Google Play'}; ${TABLE} had ${before} rows, now ${after} (${after - before} new)`)
  }
}
