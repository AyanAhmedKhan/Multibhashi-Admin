import { test } from '@japa/runner'
import { OUTAGE_ALERT, outageText, outageTransition } from '#services/analytics/quiz_outage_alert'

test.group('Quiz outage alert', () => {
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
