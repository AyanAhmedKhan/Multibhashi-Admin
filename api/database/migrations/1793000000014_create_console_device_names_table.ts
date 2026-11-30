import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * Phone model names (design/device-insights §7.5): Google Play's public supported devices list
 * (model code → retail brand and marketing name), loaded by `devices:sync-names` weekly and at
 * deploy. The Devices tab and the learner profile name model codes from it; a code it doesn't
 * hold is shown raw. Public reference data, no learner data. Additive only.
 */
export default class extends BaseSchema {
  protected tableName = 'console_device_names'

  async up() {
    this.schema.createTable(this.tableName, (table) => {
      table.charset('utf8mb4')
      table.collate('utf8mb4_unicode_ci')
      // The Build.MODEL code browsers report ("SM-A125F"); compared without case.
      table.string('model', 64).primary()
      table.string('brand', 100).notNullable().defaultTo('')
      table.string('marketing_name', 255).notNullable().defaultTo('')
      table.timestamp('updated_at').notNullable()
    })
  }

  async down() {
    this.schema.dropTable(this.tableName)
  }
}
