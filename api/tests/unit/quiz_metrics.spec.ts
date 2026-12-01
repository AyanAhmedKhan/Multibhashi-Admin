import { test } from '@japa/runner'
import type { AnswerRow } from '#services/analytics/quiz_analytics'
import {
  METRICS,
  METRIC_BY_KEY,
  answerMetrics,
  attemptMetrics,
  bucketOf,
  combine,
  compareSameQuizzes,
  compareWindows,
  CLUSTER_FACTOR,
  impactWindows,
  MIN_QUIZ_SAMPLE,
  outageDays,
  quizOfSegment,
  costMetrics,
  eventMetrics,
  histQuantile,
  isFinal,
  seg,
  stuckAfter,
  type AttemptRow,
  type CostDay,
  type MetricEvent,
  type MetricRow,
} from '#services/analytics/quiz_metrics'
import { attemptDevices, deviceMatcher, speechSeconds, withAttemptDevice } from '#services/analytics/quiz_metrics_store'
import { DIRECTIONS, RELEASE_KINDS, RELEASE_SURFACES, SEED_RELEASES } from '#services/analytics/quiz_releases'

const answer = (over: Partial<AnswerRow>): AnswerRow => ({
  key: over.key ?? `course:${Math.random()}`,
  context: 'course',
  id: 1,
  logId: 10,
  userId: 100,
  quizId: 7,
  questionId: 456,
  type: 'SQ',
  day: '2026-11-10',
  startMs: null,
  endMs: null,
  words: 40,
  sentences: 3,
  chars: 200,
  relevance: 7,
  grammar: 6,
  pronunciation: 8,
  finalPercentage: 70,
  isCorrect: true,
  onTime: true,
  timeTaken: 42,
  path: 'legacy',
  scoringVersion: null,
  promptVersion: null,
  model: null,
  evaluationStatus: null,
  attempts: 1,
  failReason: null,
  failed: false,
  notMarked: false,
  ...over,
})

const pick = (rows: MetricRow[], metric: string, segment = 'all', day?: string) =>
  rows.filter((r) => r.metric === metric && r.segment === segment && (!day || r.day === day))

const one = (rows: MetricRow[], metric: string, segment = 'all', day?: string) => {
  const found = pick(rows, metric, segment, day)
  if (found.length !== 1) throw new Error(`${metric}/${segment}: ${found.length} rows`)
  return found[0]
}

test.group('Quiz metrics: catalog', () => {
  test('every key is unique, every distribution has edges, every phase is a brief phase', ({ assert }) => {
    assert.equal(new Set(METRICS.map((m) => m.key)).size, METRICS.length)
    for (const m of METRICS) {
      assert.isAtMost(m.key.length, 64)
      if (m.kind === 'distribution') assert.isAbove(m.edges?.length ?? 0, 1, m.key)
      else assert.isUndefined(m.edges, m.key)
      for (const p of m.phases) assert.include(['0', '1', '2', '3', '4', '5', '6'], p, m.key)
    }
  })

  test('a value lands in the bucket whose lower edge it reaches; the last bucket is open-ended', ({ assert }) => {
    const edges = [0, 1, 10, 25]
    assert.equal(bucketOf(0, edges), 0)
    assert.equal(bucketOf(0.5, edges), 0)
    assert.equal(bucketOf(1, edges), 1)
    assert.equal(bucketOf(9.99, edges), 1)
    assert.equal(bucketOf(10, edges), 2)
    assert.equal(bucketOf(2500, edges), 3)
  })

  test('segment labels fit the column and carry no separators', ({ assert }) => {
    assert.equal(seg('device', null), 'device:unknown')
    assert.equal(seg('app', '1.0.0 (37)'), 'app:1.0.0_(37)')
    assert.isAtMost(seg('app', 'x'.repeat(200)).length, 64)
  })
})

test.group('Quiz metrics: answers', () => {
  test('Speaking and Writing rates count the right answers, by day and segment', ({ assert }) => {
    const device = (a: AnswerRow) => (a.userId === 100 ? { device: 'web', appVersion: '1.0.0+web.aaaa1111' } : null)
    const rows = answerMetrics(
      [
        answer({ words: 0, failed: false }),
        answer({ onTime: false }),
        answer({ onTime: null, isCorrect: null, failed: true }),
        answer({ type: 'WQ', words: 5, relevance: 9, userId: 200 }),
        answer({ type: 'WQ', words: 5, relevance: 3, userId: 200 }),
        answer({ type: 'WQ', words: 0, relevance: null, userId: 200 }),
        answer({ type: 'WQ', words: 150, context: 'webinar', userId: 200 }),
        answer({ day: '2026-11-12' }), // outside [from, to)
      ],
      device,
      '2026-11-10',
      '2026-11-12'
    )
    assert.equal(one(rows, 'sq_answers').num, 3)
    assert.deepInclude(one(rows, 'sq_late_share'), { num: 1, den: 2 }, 'null finished_on_time is left out')
    assert.deepInclude(one(rows, 'sq_no_speech_share'), { num: 1, den: 3 })
    assert.deepInclude(one(rows, 'sq_marking_failed_share'), { num: 1, den: 3 })
    assert.deepInclude(one(rows, 'sq_correct_share'), { num: 2, den: 2 })
    assert.equal(one(rows, 'wq_answers').num, 4)
    assert.deepInclude(one(rows, 'wq_empty_share'), { num: 1, den: 4 })
    assert.deepInclude(one(rows, 'wq_under_10_words_share'), { num: 2, den: 3 }, 'empty answers are not "under 10 words"')
    assert.deepInclude(one(rows, 'wq_short_high_relevance_share'), { num: 1, den: 2 })
    // segments
    assert.equal(one(rows, 'sq_answers', 'device:web').num, 3)
    assert.equal(one(rows, 'sq_answers', 'app:1.0.0+web.aaaa1111').num, 3)
    assert.equal(one(rows, 'wq_answers', 'device:unknown').num, 4)
    assert.equal(one(rows, 'wq_answers', 'context:webinar').num, 1)
    assert.lengthOf(pick(rows, 'sq_answers', 'all', '2026-11-12'), 0)
  })

  test('answers the server did not mark (quiz step A) have their own share and stay out of the path figures', ({ assert }) => {
    const notMarked = { notMarked: true, evaluationStatus: 'not_marked', relevance: 0, grammar: 0, isCorrect: false }
    const rows = answerMetrics(
      [
        answer({ path: 'evidence' }),
        answer({ ...notMarked, words: 3 }),
        answer({ type: 'WQ', path: 'evidence' }),
        answer({ ...notMarked, type: 'WQ', words: 0 }),
      ],
      () => null,
      '2026-11-10',
      '2026-11-11'
    )
    assert.deepInclude(one(rows, 'sq_not_marked_share'), { num: 1, den: 2 })
    assert.deepInclude(one(rows, 'wq_not_marked_share'), { num: 1, den: 2 })
    assert.deepInclude(one(rows, 'evidence_path_share'), { num: 2, den: 2 }, 'no path marked them')
    assert.deepInclude(one(rows, 'sq_marking_failed_share'), { num: 0, den: 2 }, 'not marked is not a failed marking')
    // Their zeros stay in the score distributions, as the model's near-zero marks did before step A.
    assert.equal(one(rows, 'sq_relevance').den, 2)
  })

  test('distributions keep the sum, the count and the buckets', ({ assert }) => {
    const rows = answerMetrics([answer({ type: 'WQ', words: 5 }), answer({ type: 'WQ', words: 120 }), answer({ type: 'WQ', words: 0 })], () => null, '2026-11-10', '2026-11-11')
    const words = one(rows, 'wq_words')
    assert.equal(words.num, 125)
    assert.equal(words.den, 3)
    // edges [0, 1, 10, 25, 50, 100, 150, 200, 300]
    assert.deepEqual(words.hist, [1, 1, 0, 0, 0, 1, 0, 0, 0])
    const tt = one(answerMetrics([answer({ timeTaken: 0 }), answer({ timeTaken: 33 })], () => null, '2026-11-10', '2026-11-11'), 'sq_time_taken')
    assert.equal(tt.den, 1, 'a zero time_taken is not a time')
  })

  test('answers are also counted per quiz and by the phone OS their attempt reported', ({ assert }) => {
    const device = (a: AnswerRow) => (a.logId === 10 ? { device: 'web', appVersion: null, os: 'ios', inApp: true } : null)
    const rows = answerMetrics(
      [answer({ quizId: 7 }), answer({ quizId: 7, words: 0 }), answer({ quizId: 9, logId: 11 }), answer({ quizId: 9, logId: 11, type: 'WQ', words: 4 })],
      device,
      '2026-11-10',
      '2026-11-11'
    )
    assert.equal(one(rows, 'sq_answers', 'quiz:7').num, 2)
    assert.deepInclude(one(rows, 'sq_no_speech_share', 'quiz:7'), { num: 1, den: 2 })
    assert.equal(one(rows, 'sq_answers', 'quiz:9').num, 1)
    assert.deepInclude(one(rows, 'wq_under_10_words_share', 'quiz:9'), { num: 1, den: 1 })
    assert.equal(one(rows, 'sq_answers', 'os:ios').num, 2)
    assert.equal(one(rows, 'sq_answers', 'in_app:yes').num, 2)
    assert.lengthOf(pick(rows, 'wq_answers', 'os:ios'), 0, 'no OS when the attempt sent no events')
    assert.equal(one(rows, 'sq_answers').num, 3, 'the all-learners rows are unchanged')
  })

  test('evidence retries are a share of evidence-marked answers only', ({ assert }) => {
    const rows = answerMetrics(
      [answer({ path: 'evidence', attempts: 2 }), answer({ path: 'evidence', attempts: 1 }), answer({ path: 'legacy' })],
      () => null,
      '2026-11-10',
      '2026-11-11'
    )
    assert.deepInclude(one(rows, 'evidence_retried_share'), { num: 1, den: 2 })
    assert.deepInclude(one(rows, 'evidence_path_share'), { num: 2, den: 3 })
  })
})

test.group('Quiz metrics: attempts', () => {
  const attempt = (over: Partial<AttemptRow>): AttemptRow => ({
    key: 'course:1',
    context: 'course',
    logId: 1,
    userId: 100,
    quizId: 7,
    day: '2026-11-10',
    startMs: null,
    finished: true,
    answered: 5,
    speakingWriting: 1,
    lastTimedOut: false,
    ...over,
  })

  test('finished and left-after-a-timeout shares; attempts with no answer are not attempts', ({ assert }) => {
    const rows = attemptMetrics(
      [
        attempt({}),
        attempt({ finished: false, lastTimedOut: true }),
        attempt({ finished: false, lastTimedOut: false, speakingWriting: 0 }),
        attempt({ answered: 0, finished: false }),
      ],
      () => null,
      '2026-11-10',
      '2026-11-11'
    )
    assert.equal(one(rows, 'attempts_started').num, 3)
    assert.deepInclude(one(rows, 'attempt_finished_share'), { num: 1, den: 3 })
    assert.deepInclude(one(rows, 'sw_attempt_finished_share'), { num: 1, den: 2 })
    assert.deepInclude(one(rows, 'attempt_left_after_timeout_share'), { num: 1, den: 3 })
  })
})

test.group('Quiz metrics: app events', () => {
  const T0 = Date.parse('2026-11-10T10:00:00+05:30')
  const dayOf = (ms: number) => new Date(ms + 19_800_000).toISOString().slice(0, 10)
  const ev = (type: string, atMin: number, over: Partial<MetricEvent> = {}): MetricEvent => ({
    type,
    userId: 100,
    logId: 10,
    questionId: 456,
    at: T0 + atMin * 60_000,
    durationSec: null,
    error: null,
    reason: null,
    outcome: null,
    stage: null,
    ms: null,
    seconds: null,
    timedOut: null,
    hadAnswer: null,
    questionType: 'SQ',
    status: null,
    voicedMs: null,
    trimmedMs: null,
    textStatus: null,
    result: null,
    quality: null,
    device: 'web',
    appVersion: null,
    os: 'ios',
    inApp: false,
    ...over,
  })

  test('step A: answers the app stopped, silent recordings and the silence trimmed', ({ assert }) => {
    const rows = eventMetrics(
      [
        ev('quiz_record_stopped', 0, { seconds: 9, voicedMs: 6000, trimmedMs: 2500 }),
        ev('quiz_record_stopped', 1, { seconds: 4, voicedMs: 0, trimmedMs: null }),
        ev('quiz_answer_blocked', 1, { status: 'no_speech' }),
        ev('quiz_record_stopped', 2, { seconds: 0.5 }),
        ev('quiz_answer_blocked', 2, { status: 'recording_too_short' }),
        ev('quiz_answer_submitted', 3, { questionType: 'WQ', textStatus: 'ok' }),
        ev('quiz_answer_blocked', 4, { questionType: 'WQ', status: 'gibberish' }),
        ev('quiz_answer_blocked', 5, { questionType: 'WQ', status: 'too_short' }),
      ],
      dayOf,
      '2026-11-10',
      '2026-11-11'
    )
    assert.deepInclude(one(rows, 'ev_record_silent_share'), { num: 2, den: 3 }, 'silent or under 1 s, of recordings stopped')
    assert.deepInclude(one(rows, 'ev_wq_blocked_share'), { num: 2, den: 3 }, 'stopped Writing submits, of Writing submits tried')
    assert.equal(one(rows, 'ev_answer_blocked').num, 4)
    assert.equal(one(rows, 'ev_answer_blocked', 'status:gibberish').num, 1)
    assert.equal(one(rows, 'ev_answer_blocked', 'status:no_speech').num, 1)
    const trimmed = one(rows, 'ev_trimmed_seconds')
    assert.equal(trimmed.den, 1, 'only recordings that report a trim')
    assert.closeTo(trimmed.num, 2.5, 1e-9)
  })

  test('step E: microphone checks by result, and recordings with a quality warning', ({ assert }) => {
    const rows = eventMetrics(
      [
        ev('quiz_mic_check', 0, { result: 'ok' }),
        ev('quiz_mic_check', 1, { result: 'quiet' }),
        ev('quiz_mic_check', 2, { result: 'skipped' }),
        ev('quiz_mic_check', 3, { result: 'cancelled' }),
        ev('quiz_record_stopped', 4, { seconds: 12, quality: 'quiet' }),
        ev('quiz_record_stopped', 5, { seconds: 20 }),
      ],
      dayOf,
      '2026-11-10',
      '2026-11-11'
    )
    assert.equal(one(rows, 'ev_mic_check').num, 4)
    assert.equal(one(rows, 'ev_mic_check', 'result:skipped').num, 1)
    assert.deepInclude(one(rows, 'ev_mic_check_ok_share'), { num: 1, den: 2 }, 'skipped and cancelled checks are left out')
    assert.deepInclude(one(rows, 'ev_record_quality_share'), { num: 1, den: 2 })
  })

  test('recording failures are a share of started + failed, with the error as a segment', ({ assert }) => {
    const rows = eventMetrics(
      [ev('quiz_record_started', 0), ev('quiz_record_started', 1), ev('quiz_record_failed', 2, { error: 'NotAllowedError', inApp: true })],
      dayOf,
      '2026-11-10',
      '2026-11-11'
    )
    assert.deepInclude(one(rows, 'ev_record_failed_share'), { num: 1, den: 3 })
    assert.equal(one(rows, 'ev_record_failed', 'error:NotAllowedError').num, 1)
    assert.equal(one(rows, 'ev_record_failed', 'in_app:yes').num, 1)
    assert.equal(one(rows, 'ev_record_started', 'os:ios').num, 2)
  })

  test('submit failures are per answer submitted; timeouts per question shown', ({ assert }) => {
    const rows = eventMetrics(
      [
        ev('quiz_question_shown', 0),
        ev('quiz_question_shown', 1, { questionId: 457, questionType: 'WQ' }),
        ev('quiz_question_shown', 2, { questionId: 458, questionType: 'MCQ' }),
        ev('quiz_answer_submitted', 3),
        ev('quiz_answer_submitted', 4, { questionId: 457, questionType: 'WQ' }),
        ev('quiz_submit_failed', 5, { stage: 'stt', error: 'ECONNABORTED' }),
        ev('quiz_question_timeout', 6, { questionId: 457, questionType: 'WQ' }),
        ev('quiz_paste_blocked', 7, { questionId: 457, questionType: 'WQ' }),
      ],
      dayOf,
      '2026-11-10',
      '2026-11-11'
    )
    assert.equal(one(rows, 'ev_sq_shown').num, 1)
    assert.equal(one(rows, 'ev_wq_shown').num, 1)
    assert.deepInclude(one(rows, 'ev_submit_failed_rate'), { num: 1, den: 2 })
    assert.equal(one(rows, 'ev_submit_failed', 'stage:stt').num, 1)
    assert.deepInclude(one(rows, 'ev_timeout_rate'), { num: 1, den: 2 }, 'choice questions are not counted')
    assert.deepInclude(one(rows, 'ev_paste_blocked_rate'), { num: 1, den: 1 })
  })

  test('stuck after a timeout: no feedback within 10 min and no other question within 30 min', ({ assert }) => {
    const timeout = ev('quiz_question_timeout', 0)
    assert.isTrue(stuckAfter(timeout, [timeout]), 'nothing happened after it')
    assert.isFalse(stuckAfter(timeout, [timeout, ev('quiz_feedback_shown', 2)]), 'feedback came')
    assert.isTrue(stuckAfter(timeout, [timeout, ev('quiz_feedback_shown', 12)]), 'feedback came too late')
    assert.isFalse(stuckAfter(timeout, [timeout, ev('quiz_question_shown', 20, { questionId: 999 })]), 'moved on')
    assert.isTrue(stuckAfter(timeout, [timeout, ev('quiz_question_shown', 31, { questionId: 999 })]), 'moved on only after 30 min')
    assert.isTrue(stuckAfter(timeout, [timeout, ev('quiz_question_shown', 5, { questionId: 999, logId: 11 })]), 'another attempt is not this one')
    assert.isTrue(stuckAfter(timeout, [timeout, ev('quiz_question_shown', 5)]), 'the same question again is not moving on')
  })

  test('the lookahead past the window decides "stuck" but is not counted itself', ({ assert }) => {
    const rows = eventMetrics(
      [
        ev('quiz_question_shown', -1),
        ev('quiz_question_timeout', 0),
        ev('quiz_question_timeout', 60 * 13 + 50, { questionId: 457 }), // 23:50 IST
        ev('quiz_question_shown', 60 * 14 + 5, { questionId: 458 }), // 00:05 IST next day
      ],
      dayOf,
      '2026-11-10',
      '2026-11-11'
    )
    assert.deepInclude(one(rows, 'ev_timeout_stuck_share'), { num: 1, den: 2 })
    assert.lengthOf(pick(rows, 'ev_sq_shown', 'all', '2026-11-11'), 0)
  })

  test('re-recording is per Speaking question, attempt and day', ({ assert }) => {
    const rows = eventMetrics(
      [
        ev('quiz_record_stopped', 0, { seconds: 4 }),
        ev('quiz_record_stopped', 1, { seconds: 31 }),
        ev('quiz_record_stopped', 2, { seconds: 12, questionId: 457 }),
      ],
      dayOf,
      '2026-11-10',
      '2026-11-11'
    )
    assert.deepInclude(one(rows, 'ev_rerecord_share'), { num: 1, den: 2 })
    assert.equal(one(rows, 'ev_recorded_seconds').den, 3)
  })
})

test.group('Quiz metrics: cost', () => {
  const day = (over: Partial<CostDay>): CostDay => ({
    day: '2026-11-10',
    speechInr: 1300,
    speechBasis: 'actual',
    markingInr: 600,
    markingBasis: 'usage',
    sqAnswers: 2000,
    markedAnswers: 3500,
    answers: 3600,
    finishedSwAttempts: 400,
    billedSeconds: 51_200,
    openaiRequests: 11_200,
    openaiTokens: 30_600_000,
    ...over,
  })

  test('per-answer figures keep their numerator and denominator; mixed bases take the weaker', ({ assert }) => {
    const rows = costMetrics([day({})])
    assert.deepInclude(one(rows, 'cost_speech_per_sq_inr'), { num: 1300, den: 2000, basis: 'actual' })
    assert.deepInclude(one(rows, 'cost_marking_per_answer_inr'), { num: 600, den: 3500, basis: 'usage' })
    assert.deepInclude(one(rows, 'cost_per_answer_inr'), { num: 1900, den: 3600, basis: 'usage' })
    assert.deepInclude(one(rows, 'stt_billed_seconds_per_sq'), { num: 51_200, den: 2000 })
    assert.deepInclude(one(rows, 'openai_requests_per_marked'), { num: 11_200, den: 3500 })
  })

  test('a day the bill has not reported has no billed-quantity rows', ({ assert }) => {
    const rows = costMetrics([day({ billedSeconds: null, openaiRequests: null, openaiTokens: null, speechBasis: 'estimated' })])
    assert.lengthOf(pick(rows, 'stt_billed_seconds_per_sq'), 0)
    assert.lengthOf(pick(rows, 'openai_requests_per_marked'), 0)
    assert.equal(one(rows, 'cost_speech_inr').basis, 'estimated')
  })
})

test.group('Quiz metrics: freezing and windows', () => {
  test('a day settles after 3 days; an estimated cost day only after 21', ({ assert }) => {
    assert.isFalse(isFinal({ metric: 'sq_answers', day: '2026-11-21', basis: null }, '2026-11-23'))
    assert.isTrue(isFinal({ metric: 'sq_answers', day: '2026-11-20', basis: null }, '2026-11-23'))
    assert.isTrue(isFinal({ metric: 'cost_speech_inr', day: '2026-11-20', basis: 'actual' }, '2026-11-23'))
    assert.isFalse(isFinal({ metric: 'cost_speech_inr', day: '2026-11-10', basis: 'estimated' }, '2026-11-23'))
    assert.isTrue(isFinal({ metric: 'cost_speech_inr', day: '2026-11-01', basis: 'estimated' }, '2026-11-23'))
  })

  test('a window is SUM(num) / SUM(den), not the mean of daily rates', ({ assert }) => {
    const def = METRIC_BY_KEY.get('sq_no_speech_share')!
    const w = combine(def, [
      { num: 10, den: 100, hist: null, basis: null },
      { num: 90, den: 900, hist: null, basis: null },
      { num: 50, den: 100, hist: null, basis: null },
    ])
    assert.closeTo(w.value!, 150 / 1100, 1e-12)
    assert.equal(combine(METRIC_BY_KEY.get('sq_answers')!, [{ num: 3, den: 0, hist: null, basis: null }, { num: 4, den: 0, hist: null, basis: null }]).value, 7)
    assert.equal(combine(METRIC_BY_KEY.get('cost_per_answer_inr')!, [{ num: 1, den: 2, hist: null, basis: 'actual' }, { num: 1, den: 2, hist: null, basis: 'estimated' }]).basis, 'estimated')
  })

  test('merged histograms give a quantile inside the right bucket', ({ assert }) => {
    const def = METRIC_BY_KEY.get('wq_words')!
    const w = combine(def, [
      { num: 0, den: 2, hist: [0, 0, 0, 0, 0, 2, 0, 0, 0], basis: null },
      { num: 0, den: 2, hist: [0, 0, 0, 0, 0, 0, 2, 0, 0], basis: null },
    ])
    assert.deepEqual(w.hist, [0, 0, 0, 0, 0, 2, 2, 0, 0])
    assert.equal(histQuantile(w.hist!, def.edges!, 50), 150, 'the median sits on the 100–150 / 150–200 boundary')
    assert.equal(histQuantile([0, 0, 0, 0, 0, 0, 0, 0, 3], def.edges!, 90), 300, 'the open-ended bucket answers its lower edge')
    assert.isNull(histQuantile([0, 0], [0, 1], 50))
  })
})

test.group('Quiz metrics: linking and units', () => {
  test("an attempt gets its learner's latest start of that quiz within 6 h", ({ assert }) => {
    const h = 3_600_000
    const match = deviceMatcher([
      { userId: 1, quizId: 7, at: 10 * h, device: 'web', appVersion: 'v1' },
      { userId: 1, quizId: 7, at: 12 * h, device: 'android', appVersion: 'v2' },
      { userId: 1, quizId: 8, at: 12 * h, device: 'ios', appVersion: null },
    ])
    assert.deepEqual(match(1, 7, 11 * h), { device: 'web', appVersion: 'v1' })
    assert.deepEqual(match(1, 7, 13 * h), { device: 'android', appVersion: 'v2' })
    assert.deepEqual(match(1, 7, 12 * h - 30_000), { device: 'android', appVersion: 'v2' }, 'a minute of clock skew')
    assert.isNull(match(1, 7, 9 * h), 'no start before it')
    assert.isNull(match(1, 7, 19 * h), 'the start is more than 6 h old')
    assert.isNull(match(2, 7, 11 * h))
    assert.isNull(match(1, 7, null))
  })

  test("an attempt's own quiz events give its phone OS, and fill a device the quiz_start match missed", ({ assert }) => {
    const ev = (logId: number | null, os: string | null, inApp = false, device: string | null = 'web', appVersion: string | null = 'v3') => ({ logId, os, inApp, device, appVersion })
    const own = attemptDevices([ev(10, 'android'), ev(10, null, true), ev(11, 'ios', false, null, null), ev(null, 'desktop')])
    assert.deepEqual(own.get(10), { device: 'web', appVersion: 'v3', os: 'android', inApp: true }, 'the first OS seen; any in-app event marks the attempt')
    assert.equal(own.size, 2, 'events without an attempt id link nothing')
    assert.deepEqual(withAttemptDevice({ device: 'web', appVersion: 'v1' }, own.get(10)), { device: 'web', appVersion: 'v1', os: 'android', inApp: true }, 'quiz_start keeps its device and version')
    assert.deepEqual(withAttemptDevice(null, own.get(10)), { device: 'web', appVersion: 'v3', os: 'android', inApp: true })
    assert.deepEqual(withAttemptDevice({ device: 'web', appVersion: null }, undefined), { device: 'web', appVersion: null })
    assert.isNull(withAttemptDevice(null, undefined))
  })

  test('speech usage converts to seconds; anything that is not time is ignored', ({ assert }) => {
    assert.equal(speechSeconds('seconds', 90), 90)
    assert.equal(speechSeconds('Minutes', 2), 120)
    assert.equal(speechSeconds('hour', 1), 3600)
    assert.isNull(speechSeconds('requests', 5))
  })
})

test.group('Quiz release log: seed list', () => {
  test('every seeded change is well formed and points at real metrics', ({ assert }) => {
    const titles = new Set<string>()
    for (const r of SEED_RELEASES) {
      assert.isFalse(titles.has(r.title), `duplicate title ${r.title}`)
      titles.add(r.title)
      assert.isAtMost(r.title.length, 160)
      assert.include(RELEASE_KINDS, r.kind)
      assert.include(RELEASE_SURFACES, r.surface)
      if (r.deployedAt) assert.isFalse(Number.isNaN(Date.parse(r.deployedAt)), r.title)
      for (const e of r.expects ?? []) {
        assert.isTrue(METRIC_BY_KEY.has(e.metric), `${r.title}: ${e.metric}`)
        assert.include(DIRECTIONS, e.direction)
      }
    }
  })
})

test.group('Quiz metrics: before vs after', () => {
  const days = (from: string, n: number, f: (i: number) => Partial<MetricRow>) =>
    Array.from({ length: n }, (_, i) => ({
      day: new Date(Date.parse(`${from}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10),
      num: 0,
      den: 0,
      hist: null,
      basis: null,
      ...f(i),
    }))

  test('windows: 28 days before the deploy day; after starts 3 days later and stops at the data', ({ assert }) => {
    // 16 Nov 16:40 IST
    const w = impactWindows('2026-11-16T11:10:31.000Z', { lastDay: '2026-11-24' })
    assert.equal(w.deployDay, '2026-11-16')
    assert.deepEqual(w.before, { from: '2026-10-19', to: '2026-11-15', days: 28 })
    assert.deepEqual(w.after, { from: '2026-11-19', to: '2026-11-24', days: 6 })
    // 23 Nov 23:35 IST is still the 23rd in IST, although it is 18:05 UTC
    assert.equal(impactWindows('2026-11-23T18:05:27.000Z', { lastDay: '2026-11-24' }).deployDay, '2026-11-23')
    assert.isNull(impactWindows('2026-11-23T18:05:27.000Z', { lastDay: '2026-11-24' }).after, 'nothing after yet')
    assert.deepEqual(impactWindows('2026-10-01T06:00:00.000Z', { lastDay: '2026-12-31', windowDays: 14, skipDays: 0 }).after, { from: '2026-10-01', to: '2026-10-14', days: 14 })
  })

  test('a rate that clearly fell is "better" when lower is better', ({ assert }) => {
    const def = METRIC_BY_KEY.get('sq_no_speech_share')!
    const before = days('2026-10-19', 28, () => ({ num: 50, den: 1000 }))
    const after = days('2026-11-19', 14, () => ({ num: 25, den: 1000 }))
    const r = compareWindows(def, before, after, 14)
    assert.closeTo(r.before.value!, 0.05, 1e-9)
    assert.closeTo(r.after.value!, 0.025, 1e-9)
    assert.closeTo(r.change!, -0.025, 1e-9)
    assert.isBelow(r.interval![1], 0)
    assert.equal(r.verdict, 'better')
  })

  test('the interval is widened for clustered answers, and a small move stays "no clear change"', ({ assert }) => {
    const def = METRIC_BY_KEY.get('sq_late_share')!
    const before = days('2026-10-19', 28, () => ({ num: 100, den: 1000 }))
    const after = days('2026-11-19', 14, () => ({ num: 101, den: 1000 }))
    const r = compareWindows(def, before, after, 14)
    const p1 = 0.1
    const p2 = 0.101
    const se = Math.sqrt((p1 * (1 - p1)) / 28000 + (p2 * (1 - p2)) / 14000) * CLUSTER_FACTOR
    assert.closeTo(r.interval![1] - r.interval![0], 2 * 1.96 * se, 1e-9)
    assert.equal(r.verdict, 'no_clear_change')
  })

  test('guardrails that move are flagged "changed"; too few answers or days give no verdict', ({ assert }) => {
    const pass = METRIC_BY_KEY.get('sq_correct_share')!
    const moved = compareWindows(pass, days('2026-10-19', 28, () => ({ num: 600, den: 1000 })), days('2026-11-19', 14, () => ({ num: 750, den: 1000 })), 14)
    assert.equal(moved.verdict, 'changed')
    const few = compareWindows(pass, days('2026-10-19', 28, () => ({ num: 3, den: 5 })), days('2026-11-19', 14, () => ({ num: 4, den: 5 })), 14)
    assert.equal(few.verdict, 'too_few')
    const early = compareWindows(pass, days('2026-10-19', 28, () => ({ num: 600, den: 1000 })), days('2026-11-19', 3, () => ({ num: 750, den: 1000 })), 3)
    assert.equal(early.verdict, 'too_early')
    const none = compareWindows(pass, days('2026-10-19', 28, () => ({ num: 600, den: 1000 })), [], 0)
    assert.equal(none.verdict, 'too_early')
  })

  test('counts compare per day; costs use SUM/SUM with day-to-day spread', ({ assert }) => {
    const count = compareWindows(METRIC_BY_KEY.get('sq_answers')!, days('2026-10-19', 28, () => ({ num: 2000 })), days('2026-11-19', 14, (i) => ({ num: 9000 + i })), 14)
    assert.equal(count.before.value, 2000)
    assert.closeTo(count.after.value!, 9006.5, 1e-9)
    assert.equal(count.before.sample, 56000)
    const cost = METRIC_BY_KEY.get('cost_speech_per_sq_inr')!
    const r = compareWindows(cost, days('2026-10-19', 28, (i) => ({ num: 1300 + (i % 2) * 20, den: 2000 })), days('2026-11-19', 14, (i) => ({ num: 1600 + (i % 2) * 20, den: 2000 })), 14)
    assert.closeTo(r.before.value!, (14 * 1300 + 14 * 1320) / 56000, 1e-9)
    assert.equal(r.verdict, 'changed', 'a longer answer costs more: "context" metrics report a change, not good or bad')
  })

  test('marking outages: a day far above the usual failure rate, with enough answers to tell', ({ assert }) => {
    const r = (day: string, metric: string, num: number, den: number) => ({ day, metric, num, den })
    const list = outageDays([
      r('2026-11-24', 'sq_marking_failed_share', 120, 1766), // 7 %: a normal day
      r('2026-11-24', 'wq_marking_failed_share', 353, 1460), // 24 %
      r('2026-11-25', 'sq_marking_failed_share', 1531, 3177), // 48 %
      r('2026-11-25', 'wq_marking_failed_share', 1314, 2513),
      r('2026-11-26', 'sq_marking_failed_share', 240, 4075), // Speaking normal, Writing down
      r('2026-11-26', 'wq_marking_failed_share', 1300, 3054), // 43 %
      r('2026-09-08', 'sq_marking_failed_share', 2, 10), // 20 % of 10 answers: too few to call
      r('2026-11-25', 'sq_answers', 3177, 0), // other metrics are ignored
    ])
    assert.deepEqual(
      list.map((d) => d.day),
      ['2026-11-25', '2026-11-26']
    )
    assert.deepInclude(list[0], { sqAnswers: 3177, sqFailed: 1531, wqAnswers: 2513, wqFailed: 1314 })
  })

  test('same quizzes: a change in which quizzes were given is not read as an effect', ({ assert }) => {
    const def = METRIC_BY_KEY.get('wq_under_10_words_share')!
    // Quiz 1 has short answers (60 % under 10 words), quiz 2 long ones (20 %). Neither changes;
    // the after window is mostly quiz 1 (a bulk assignment).
    const before = [
      { quizId: 1, num: 600, den: 1000 },
      { quizId: 2, num: 800, den: 4000 },
    ]
    const after = [
      { quizId: 1, num: 2400, den: 4000 },
      { quizId: 2, num: 200, den: 1000 },
    ]
    const whole = compareWindows(def, [{ day: '2026-11-01', num: 1400, den: 5000, hist: null, basis: null }], [{ day: '2026-11-20', num: 2600, den: 5000, hist: null, basis: null }], 10)
    assert.equal(whole.verdict, 'worse', 'the whole window reads 28 % → 52 %')
    const same = compareSameQuizzes(def, before, after, 10)!
    assert.closeTo(same.change!, 0, 1e-12)
    assert.closeTo(same.before!, 0.52, 1e-12, 'standardised to the after mix')
    assert.equal(same.verdict, 'no_clear_change')
    assert.equal(same.quizzes, 2)
    assert.equal(same.coverage, 1)
  })

  test('same quizzes: a real move on every quiz is found; unmatched quizzes are left out and reported', ({ assert }) => {
    const def = METRIC_BY_KEY.get('sq_no_speech_share')!
    const before = [
      { quizId: 1, num: 100, den: 1000 },
      { quizId: 2, num: 50, den: 1000 },
      { quizId: 3, num: 5, den: MIN_QUIZ_SAMPLE - 1 }, // too few before
    ]
    const after = [
      { quizId: 1, num: 50, den: 1000 },
      { quizId: 2, num: 25, den: 1000 },
      { quizId: 3, num: 10, den: 500 },
      { quizId: 4, num: 90, den: 500 }, // new quiz
    ]
    const r = compareSameQuizzes(def, before, after, 10)!
    assert.closeTo(r.change!, -0.0375, 1e-12)
    assert.equal(r.verdict, 'better')
    assert.equal(r.quizzes, 2)
    assert.closeTo(r.coverage!, 2000 / 3000, 1e-12)
    assert.deepEqual(r.sample, { before: 2000, after: 2000 })
    assert.equal(compareSameQuizzes(def, before, after, 3)!.verdict, 'too_early')
    assert.equal(compareSameQuizzes(def, [], after, 10)!.verdict, 'too_few')
    assert.isNull(compareSameQuizzes(METRIC_BY_KEY.get('sq_answers')!, before, after, 10), 'counts have no same-quiz comparison')
  })

  test('same quizzes: distribution means need the spread for an interval', ({ assert }) => {
    const def = METRIC_BY_KEY.get('wq_words')!
    const before = [{ quizId: 1, num: 25_000, den: 1000 }]
    const after = [{ quizId: 1, num: 12_000, den: 1000 }]
    const withSpread = compareSameQuizzes(def, before, after, 10, { before: 400, after: 200 })!
    assert.closeTo(withSpread.change!, -13, 1e-9)
    assert.equal(withSpread.verdict, 'changed', 'words per answer is "context": changed, not better or worse')
    const without = compareSameQuizzes(def, before, after, 10)!
    assert.isNull(without.interval)
    assert.equal(without.verdict, 'too_few')
    assert.equal(quizOfSegment('quiz:123'), 123)
    assert.isNull(quizOfSegment('quiz:abc'))
    assert.isNull(quizOfSegment('os:ios'))
  })

  test('distributions compare means and also report medians', ({ assert }) => {
    const def = METRIC_BY_KEY.get('wq_words')!
    // edges [0, 1, 10, 25, 50, 100, 150, 200, 300]
    const hb = [0, 200, 400, 300, 100, 0, 0, 0, 0]
    const ha = [0, 50, 150, 250, 300, 200, 50, 0, 0]
    const r = compareWindows(def, days('2026-10-19', 1, () => ({ num: 20000, den: 1000, hist: hb })), days('2026-11-19', 7, (i) => (i === 0 ? { num: 40000, den: 1000, hist: ha } : {})), 7)
    assert.equal(r.before.value, 20)
    assert.equal(r.after.value, 40)
    assert.isAbove(r.after.median!, r.before.median!)
    assert.equal(r.verdict, 'changed')
  })
})
