import { test } from '@japa/runner'
import { withJobLock } from '#services/analytics/job_lock'

/**
 * The alerts' job lock against the local MySQL: two overlapping runs, one sends. A lock taken
 * and released leaves nothing behind, and a run that throws still releases it.
 */
test.group('Quiz alert job lock', () => {
  test('an overlapping run does not run; the lock is free again afterwards', async ({ assert }) => {
    const name = `mb_admin_test_lock_${Date.now()}`
    let release: () => void = () => {}
    const holding = new Promise<void>((resolve) => (release = resolve))
    let entered!: () => void
    const inside = new Promise<void>((resolve) => (entered = resolve))
    const first = withJobLock(name, async () => {
      entered()
      await holding
      return 'first'
    })
    await inside
    const second = await withJobLock(name, async () => 'second')
    assert.deepEqual(second, { ran: false })
    release()
    assert.deepEqual(await first, { ran: true, value: 'first' })
    assert.deepEqual(await withJobLock(name, async () => 'third'), { ran: true, value: 'third' })
  })

  test('a run that throws releases the lock', async ({ assert }) => {
    const name = `mb_admin_test_lock_throw_${Date.now()}`
    await assert.rejects(
      () => withJobLock(name, async () => Promise.reject(new Error('boom'))),
      'boom'
    )
    assert.deepEqual(await withJobLock(name, async () => 1), { ran: true, value: 1 })
  })
})
