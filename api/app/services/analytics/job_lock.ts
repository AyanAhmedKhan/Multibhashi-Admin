import db from '@adonisjs/lucid/services/db'

/**
 * Runs `fn` while holding a MySQL named lock, so two overlapping cron runs of the same alert
 * (a slow database can make a 10-minute job meet the next one) never both send. The lock lives
 * on one pinned connection (a transaction) and is released when `fn` ends or throws; MySQL also
 * drops it if the process dies. Returns { ran: false } without running `fn` when another run
 * holds it.
 */
export async function withJobLock<T>(
  name: string,
  fn: () => Promise<T>
): Promise<{ ran: true; value: T } | { ran: false }> {
  const trx = await db.transaction()
  try {
    const got = await trx.rawQuery('SELECT GET_LOCK(?, 0) AS got', [name])
    const rows = (Array.isArray(got) ? got[0] : got) as { got?: unknown }[] | undefined
    if (Number(rows?.[0]?.got) !== 1) return { ran: false }
    try {
      return { ran: true, value: await fn() }
    } finally {
      await trx.rawQuery('SELECT RELEASE_LOCK(?)', [name])
    }
  } finally {
    await trx.commit()
  }
}
