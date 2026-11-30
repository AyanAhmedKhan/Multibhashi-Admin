import { test } from '@japa/runner'
import { DEFAULT_THRESHOLD_INR, FALLBACK_RATES, alertText, dueAlerts, estimateSpend, projectDay, type AlertKind } from '#services/analytics/quiz_spend_alert'

const H = 3_600_000

test.group('Quiz spend alert', () => {
  test("today's spend = Speaking answers × speech rate + marked answers × marking rate", ({ assert }) => {
    const s = estimateSpend({ sqAnswers: 3000, markedAnswers: 5200, speechPerSq: 0.5, markingPerMarked: 0.14 })
    assert.closeTo(s.speechInr, 1500, 1e-9)
    assert.closeTo(s.markingInr, 728, 1e-9)
    assert.closeTo(s.totalInr, 2228, 1e-9)
  })

  test('without settled cost days the late-November rates are used', ({ assert }) => {
    const s = estimateSpend({ sqAnswers: 100, markedAnswers: 100, speechPerSq: null, markingPerMarked: null })
    assert.equal(s.speechPerSq, FALLBACK_RATES.speechPerSq)
    assert.closeTo(s.totalInr, 100 * (FALLBACK_RATES.speechPerSq + FALLBACK_RATES.markingPerMarked), 1e-9)
  })

  test('the day is projected only after 10:00 IST, at the pace so far', ({ assert }) => {
    assert.isNull(projectDay(1000, 9 * H))
    assert.closeTo(projectDay(1000, 12 * H)!, 2000, 1e-9)
    assert.closeTo(projectDay(1000, 30 * H)!, 1000, 1e-9, 'never past the end of the day')
  })

  test('each alert goes once a day; "spent" replaces "on course"', ({ assert }) => {
    const none = new Set<AlertKind>()
    assert.deepEqual(dueAlerts({ totalInr: 1000, projectedInr: null, thresholdInr: 3500, sent: none }), [])
    assert.deepEqual(dueAlerts({ totalInr: 2000, projectedInr: 4200, thresholdInr: 3500, sent: none }), ['on_course'])
    assert.deepEqual(dueAlerts({ totalInr: 2000, projectedInr: 4200, thresholdInr: 3500, sent: new Set<AlertKind>(['on_course']) }), [])
    assert.deepEqual(dueAlerts({ totalInr: 3600, projectedInr: 6000, thresholdInr: 3500, sent: new Set<AlertKind>(['on_course']) }), ['spent'])
    assert.deepEqual(dueAlerts({ totalInr: 3900, projectedInr: 6000, thresholdInr: 3500, sent: new Set<AlertKind>(['spent']) }), [])
    assert.equal(DEFAULT_THRESHOLD_INR, 3500)
  })

  test('the alert says the day, the estimate and where to look', ({ assert }) => {
    const t = alertText('spent', { totalInr: 3612.4, projectedInr: 5100, thresholdInr: 3500, sqAnswers: 4200, markedAnswers: 7100, day: '2026-11-30' })
    assert.equal(t.title, 'Quiz AI spend passed ₹3,500 today')
    assert.include(t.body, '₹3,612')
    assert.include(t.body, '4,200 Speaking answers')
    assert.include(t.body, 'Insights → Quizzes')
    assert.equal(alertText('on_course', { totalInr: 2000, projectedInr: 4210, thresholdInr: 3500, sqAnswers: 1, markedAnswers: 1, day: 'x' }).title, 'Quiz AI spend is on course for ₹4,210 today')
  })
})
