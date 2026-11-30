import { test } from '@japa/runner'
import {
  OUTAGE_ALERT,
  outageOpen,
  outageText,
  outageTransition,
  windowCounts,
} from '#services/analytics/quiz_outage_alert'
import { ntfyRequest } from '#services/analytics/ntfy'
import { alertText } from '#services/analytics/quiz_spend_alert'

const HOUR = 3_600_000

test.group('Quiz outage alert', () => {
  test('an open outage lapses after 6 hours, so the next one still alerts', ({ assert }) => {
    const now = Date.UTC(2026, 11, 1, 6, 0)
    const at = (hoursAgo: number, targetId = 'outage:2026-12-01T00:00') => ({
      targetId,
      createdMs: now - hoursAgo * HOUR,
    })
    assert.isFalse(outageOpen(null, now), 'never alerted')
    assert.isTrue(outageOpen(at(1), now))
    assert.isFalse(outageOpen(at(1, 'recovered:2026-12-01T05:00'), now), 'recovered')
    assert.isFalse(
      outageOpen(at(OUTAGE_ALERT.openMaxHours), now),
      'lapsed: traffic fell too low to recover'
    )
    assert.isFalse(outageOpen({ targetId: 'outage:x', createdMs: null }, now), 'no time: not open')
    // after school the window is too small to show recovery; next morning it alerts again
    assert.equal(outageTransition({ answers: 400, failed: 120 }, outageOpen(at(15), now)), 'outage')
  })

  test('counts by the server window: failed answers with no words count, empty unmarked ones do not', ({
    assert,
  }) => {
    assert.deepEqual(
      windowCounts([
        { words: 30, failed: false },
        { words: 12, failed: true },
        { words: 0, failed: true },
        { words: 0, failed: false },
      ]),
      { answers: 3, failed: 2 }
    )
  })

  test('alerts go to ntfy as JSON: ₹ and other text never sit in a header', ({ assert }) => {
    const spend = alertText('spent', {
      totalInr: 3612,
      projectedInr: null,
      thresholdInr: 3500,
      sqAnswers: 1,
      markedAnswers: 1,
      day: '2026-12-01',
    })
    const { url, init } = ntfyRequest('quiz-alerts', {
      title: spend.title,
      message: spend.body,
      priority: 4,
    })
    assert.equal(url, 'https://ntfy.sh/')
    for (const value of Object.values(init.headers)) assert.match(value, /^[\x20-\x7e]*$/)
    const body = JSON.parse(init.body)
    assert.equal(body.topic, 'quiz-alerts')
    assert.equal(body.title, spend.title)
    assert.include(body.title, '₹')
    assert.equal(body.priority, 4)
    // the request Node's fetch builds from it is accepted (a ₹ header threw before sending)
    assert.doesNotThrow(() => new Request(url, init))
    assert.throws(() => new Request(url, { method: 'POST', headers: { Title: spend.title } }))
  })

  test('an outage opens at 15 % failed with enough answers, and closes under half of that', ({
    assert,
  }) => {
    assert.equal(outageTransition({ answers: 200, failed: 14 }, false), null, 'a normal 7 %')
    assert.equal(outageTransition({ answers: 200, failed: 40 }, false), 'outage')
    assert.equal(
      outageTransition({ answers: 200, failed: 40 }, true),
      null,
      'already alerted: no repeat'
    )
    assert.equal(
      outageTransition({ answers: 200, failed: 20 }, true),
      null,
      '10 % is not yet recovered'
    )
    assert.equal(outageTransition({ answers: 200, failed: 10 }, true), 'recovered')
    assert.equal(
      outageTransition({ answers: OUTAGE_ALERT.minAnswers - 1, failed: 40 }, false),
      null,
      'too few answers to tell'
    )
  })

  test('the alert says how many answers failed and what to do', ({ assert }) => {
    const t = outageText('outage', { answers: 300, failed: 150 }, 30)
    assert.equal(t.title, 'Quiz marking failing: 50% in the last 30 min')
    assert.include(t.body, '150 of 300')
    assert.include(t.body, 'quiz:remark-failed')
    assert.equal(
      outageText('recovered', { answers: 300, failed: 6 }, 30).title,
      'Quiz marking recovered'
    )
  })
})
