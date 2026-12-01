import db from '@adonisjs/lucid/services/db'

/**
 * Whether a table exists in the shared database (cached a minute). The console runs
 * against databases where some monolith tables don't exist (local dev, staging copies).
 */
const cache = new Map<string, { at: number; exists: boolean }>()

export async function tableExists(name: string) {
  const hit = cache.get(name)
  if (hit && Date.now() - hit.at < 60_000) return hit.exists
  const rows = await db
    .from('information_schema.tables')
    .whereRaw('table_schema = DATABASE()')
    .where('table_name', name)
    .count('* as total')
  const exists = Number(rows[0]?.total ?? 0) > 0
  cache.set(name, { at: Date.now(), exists })
  return exists
}

/**
 * Whether a table has a column (cached ten minutes). For columns another app adds to the shared
 * database on its own schedule (teachers-dashboard's student_sessions.device_info): production
 * can lack a column the local database has, as the live Classes page found on 29 Nov 2026.
 * A failed check answers false, uncached.
 */
const columnCache = new Map<string, { at: number; exists: boolean }>()

export async function columnExists(table: string, column: string) {
  const key = `${table}.${column}`
  const hit = columnCache.get(key)
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.exists
  try {
    const rows = await db
      .from('information_schema.columns')
      .whereRaw('table_schema = DATABASE()')
      .where('table_name', table)
      .where('column_name', column)
      .count('* as total')
    const exists = Number(rows[0]?.total ?? 0) > 0
    columnCache.set(key, { at: Date.now(), exists })
    return exists
  } catch {
    return false
  }
}

/** Columns that must never leave the server, whatever the table. */
const SECRET = /pass|token|otp|secret|salt|hash|pin_?code|remember|api_?key|private|fcm|device_?id|session_?key/i

/** A row without secret-looking columns, ready to show on a profile page. */
export function withoutSecrets(row: Record<string, unknown> | null | undefined) {
  if (!row) return null
  return Object.fromEntries(Object.entries(row).filter(([key]) => !SECRET.test(key)))
}
