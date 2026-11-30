import { test } from '@japa/runner'
import { ProductInsights, change } from '#services/product_analytics/insights'
import * as Q from '#services/product_analytics/insights_sql'
import { readWarehouseConfig } from '#services/product_analytics/config'
import { Refs } from '#services/product_analytics/warehouse'
import { FakeWarehouse, TEST_CONFIG } from '#tests/unit/helpers/fake_warehouse'

const r = new Refs('test-project-123', 'product_analytics')
const RANGE = Q.dayRange(7, '2026-11-22')

/** A fake BigQuery answering by which query it is. */
function bq(answers: [RegExp | string, Record<string, unknown>[]][]) {
  return new FakeWarehouse((sql) => {
    for (const [match, rows] of answers) if (typeof match === 'string' ? sql.includes(match) : match.test(sql)) return rows
    return []
  })
}

/** Model names as console_device_names would give them (lower-cased codes). */
const NAMES = new Map([
  ['sm-a125f', { brand: 'Samsung', name: 'Galaxy A12' }],
  ['sm-m315f', { brand: 'Samsung', name: 'Galaxy M31' }],
  ['rmx3085', { brand: 'realme', name: 'realme 8' }],
])
const fakeNames = async (models: (string | null | undefined)[]) => new Map([...NAMES].filter(([code]) => models.some((m) => m?.toLowerCase() === code)))

const insightsOn = (warehouse: FakeWarehouse) => new ProductInsights({ config: TEST_CONFIG, warehouse, today: () => '2026-11-22', deviceNames: fakeNames })

/** The Devices query's answer: [dimension, value, people, sessions] rows. */
const deviceRows = (rows: [string, string | null, number, number?][]) =>
  bq([["'device_type' AS dimension", rows.map(([dimension, value, people, sessions]) => ({ dimension, value, people, sessions: sessions ?? people * 3 }))]])

test.group('Product insights: states (MUL-152)', () => {
  test('without settings every page says "not connected" with the missing names only', async ({ assert }) => {
    const insights = new ProductInsights({ config: await readWarehouseConfig(() => undefined) })
    for (const answer of [await insights.status(), await insights.overview(RANGE), await insights.funnels(RANGE), await insights.health(RANGE)]) {
      assert.deepEqual(answer, {
        connected: false,
        missing: ['GCP_ANALYTICS_PROJECT', 'GCP_ANALYTICS_CREDENTIALS_JSON (or GCP_ANALYTICS_CREDENTIALS_FILE)'],
        problem: null,
        location: 'asia-south1',
      })
    }
  })

  test('missing tables are "not ready yet", other BigQuery errors a 502', async ({ assert }) => {
    const missing = new FakeWarehouse(() => {
      throw Object.assign(new Error('Not found: Table test-project-123:product_analytics.m_sessions was not found in location asia-south1'), { code: 404 })
    })
    const answer = await insightsOn(missing).overview(RANGE)
    assert.deepInclude(answer, { connected: true, ready: false })
    const broken = new FakeWarehouse(() => {
      throw new Error('Access Denied: User does not have bigquery.jobs.create permission')
    })
    await assert.rejects(() => insightsOn(broken).overview(RANGE), /BigQuery: Access Denied/)
  })

  test('answers are cached for the same range', async ({ assert }) => {
    const warehouse = bq([])
    const insights = insightsOn(warehouse)
    await insights.screens(RANGE)
    const after = warehouse.queries.length
    await insights.screens(RANGE)
    assert.equal(warehouse.queries.length, after)
    await insights.screens(Q.dayRange(14, '2026-11-22'))
    assert.isAbove(warehouse.queries.length, after)
  })
})

test.group('Product insights: pages (MUL-152)', () => {
  test('overview: daily series filled, totals, stickiness, activation and changes', async ({ assert }) => {
    const warehouse = bq([
      ['AS dau, COUNT(DISTINCT person) AS visitors', [{ day: { value: '2026-11-20' }, dau: 10, visitors: 14, sessions: 20, seconds: 1200 }]],
      ['AS period_active', [{ dau: 8, wau: 30, mau: 100, period_active: 30, prev_active: 25, sessions: 80, prev_sessions: 100, seconds: 48000 }]],
      ['AS signups', [{ day: { value: '2026-11-14' }, signups: 4 }, { day: { value: '2026-11-21' }, signups: 6 }]],
      ['AS activated', [{ cohort: 40, activated: 10, by_signup: 0 }]],
    ])
    const a = await insightsOn(warehouse).overview(RANGE)
    assert.isTrue(a.connected && a.ready)
    if (!a.connected || !a.ready) return
    assert.lengthOf(a.series, 7)
    assert.equal(a.series[0].day, '2026-11-16')
    assert.deepInclude(a.series[4], { day: '2026-11-20', activeLearners: 10, sessions: 20, minutes: 20 })
    assert.deepInclude(a.totals, { wau: 30, mau: 100, periodActiveChange: 20, sessionsChange: -20, avgSessionMinutes: 10, newVerified: 6, prevVerified: 4, newVerifiedChange: 50 })
    assert.deepEqual(a.totals.activation, { cohort: 40, activated: 10, rate: 25, bySignup: 0 })
    // (10 active on one day of 7) / 7 / 100 MAU
    assert.equal(a.totals.stickiness, 1.4)
    for (const q of warehouse.queries) assert.deepInclude(q.params!, { from_day: '2026-11-16', to_day: '2026-11-22', prev_from: '2026-11-09', prev_to: '2026-11-15' })
  })

  test('screens: users from merged sketches, median dwell from the summed histogram, paths', async ({ assert }) => {
    const warehouse = bq([
      ['LIMIT 80', [{ screen: 'Home', views: 100, exits: 25, prev_views: 80 }]],
      ['HLL_COUNT.MERGE(users_hll) AS users', [{ screen: 'Home', users: 40 }]],
      ['UNNEST(dwell_hist)', [0, 0, 50, 50].map((n, bucket) => ({ screen: 'Home', bucket, n }))],
      ["'in' AS direction", [{ screen: 'Home', direction: 'in', other: '(entry)', n: 60 }, { screen: 'Home', direction: 'out', other: 'Classes', n: 30 }]],
    ])
    const a = await insightsOn(warehouse).screens(RANGE)
    if (!a.connected || !a.ready) throw new Error('not ready')
    assert.deepInclude(a.screens[0], { screen: 'Home', views: 100, users: 40, exits: 25, exitRate: 25, viewsChange: 25, medianSeconds: 20 })
    assert.deepEqual(a.screens[0].into, [{ screen: '(entry)', views: 60 }])
    assert.deepEqual(a.screens[0].outOf, [{ screen: 'Classes', views: 30 }])
  })

  test('features: adoption is 7-day users over 7-day actives; the retention matrix by first feature', async ({ assert }) => {
    const warehouse = bq([
      [
        'AS users_7d',
        [
          { feature: '_active', users: 500, users_7d: 200, prev_users: 450 },
          { feature: 'ai_tutor', users: 120, users_7d: 50, prev_users: 100, uses: 360 },
        ],
      ],
      ['week_offset IN (1, 2, 4)', [{ first_feature: 'ai_tutor', week_offset: 1, cohort: 40, active: 10 }]],
    ])
    const a = await insightsOn(warehouse).features(RANGE)
    if (!a.connected || !a.ready) throw new Error('not ready')
    const tutor = a.features.find((f) => f.key === 'ai_tutor')!
    assert.deepInclude(tutor, { users: 120, prevUsers: 100, usersChange: 20, adoption: 25, usesPerUser: 3 })
    assert.equal(a.wau, 200)
    assert.deepEqual(a.retention, [{ feature: 'ai_tutor', label: 'AI tutor class', week1: { cohort: 40, rate: 25 }, week2: null, week4: null }])
  })

  test('funnels: people per step, step conversion, drop and the change against the period before', async ({ assert }) => {
    const steps = (segment: string, users: number[], prev = false) =>
      users.map((u, k) => ({ funnel: 'quiz', segment, step: k, users: u, median_gap_s: k ? 30 * k : null, prev }))
    const warehouse = new FakeWarehouse((sql) => {
      if (sql.includes("IFNULL(b.platform, '(unknown)') AS segment")) return [...steps('web', [60, 40, 20, 10]), ...steps('android', [40, 30, 20, 10])]
      if (sql.includes('CAST(@prev_from AS DATE)')) return steps('all', [80, 60, 40, 30])
      return steps('all', [100, 70, 40, 20])
    })
    const a = await insightsOn(warehouse).funnels(RANGE, 'platform', 'quiz')
    if (!a.connected || !a.ready) throw new Error('not ready')
    const quiz = a.funnels.find((f) => f.key === 'quiz')!
    assert.deepEqual(
      quiz.steps.map((s) => [s.users, s.fromPrevious, s.fromFirst, s.dropped, s.medianGapSeconds]),
      [
        [100, null, 100, 0, null],
        [70, 70, 70, 30, 30],
        [40, 57.1, 40, 30, 60],
        [20, 50, 20, 20, 90],
      ]
    )
    assert.equal(quiz.conversion, 20)
    assert.equal(quiz.conversionBefore, 37.5)
    assert.deepEqual(quiz.previous, [80, 60, 40, 30])
    assert.deepEqual(a.segments, [
      { segment: 'web', steps: [60, 40, 20, 10], conversion: 16.7 },
      { segment: 'android', steps: [40, 30, 20, 10], conversion: 25 },
    ])
    // The other funnels have no rows here: zeros, not errors.
    assert.equal(a.funnels.find((f) => f.key === 'signup')!.steps[0].users, 0)
  })

  test('drop-offs: segments for everyone, the learner list only when allowed', async ({ assert }) => {
    const answers: [string, Record<string, unknown>[]][] = [
      ["'platform' AS dimension", [{ dimension: 'platform', value: 'web', people: 7 }, { dimension: 'app_version', value: '1.0.0', people: 7 }]],
      ['i.td_user_id', [{ td_user_id: 42, signed_in: true, platform: 'web', start_date: { value: '2026-11-20' }, last_step_at: { value: '2026-11-20T10:00:00Z' } }]],
    ]
    const without = bq(answers)
    const a = await insightsOn(without).dropoffs(RANGE, 'signup', 3, false)
    if (!a.connected || !a.ready) throw new Error('not ready')
    assert.isNull(a.learners)
    assert.lengthOf(without.queries, 1)
    assert.deepInclude(a, { stoppedAfter: 'OTP requested', nextStep: 'OTP verified', total: 7 })
    assert.deepEqual(without.queries[0].params, { ...Q.rangeParams(RANGE), funnel: 'signup', reached: 3 })

    const withLearners = await insightsOn(bq(answers)).dropoffs(RANGE, 'signup', 3, true)
    if (!withLearners.connected || !withLearners.ready) throw new Error('not ready')
    assert.deepEqual(withLearners.learners, [{ tdUserId: 42, signedIn: true, platform: 'web', appVersion: null, channel: null, startDate: '2026-11-20', lastStepAt: '2026-11-20T10:00:00Z' }])
  })

  test('drop-offs refuse a step outside the funnel', async ({ assert }) => {
    const insights = insightsOn(bq([]))
    assert.throws(() => insights.dropoffs(RANGE, 'quiz', 4, false), /between 1 and 3/)
    assert.throws(() => insights.dropoffs(RANGE, 'nope', 1, false), /Unknown funnel/)
  })

  test('retention: cohorts as shares per week since sign-up, only the filters given', async ({ assert }) => {
    const warehouse = bq([
      [
        'GROUP BY cohort_week, week_offset',
        [
          { cohort_week: { value: '2026-11-09' }, week_offset: 0, cohort: 50, active: 50 },
          { cohort_week: { value: '2026-11-09' }, week_offset: 1, cohort: 50, active: 20 },
        ],
      ],
      ["'channel' AS dimension", [{ dimension: 'channel', value: 'google', people: 30 }, { dimension: 'basis', value: 'first_seen', people: 50 }]],
    ])
    const a = await insightsOn(warehouse).retention(RANGE, { channel: 'google' })
    if (!a.connected || !a.ready) throw new Error('not ready')
    assert.deepEqual(a.cohorts[0].weeks.slice(0, 3), [100, 40, null])
    assert.deepEqual(a.channels, [{ value: 'google', people: 30 }])
    const sql = warehouse.queries.find((q) => q.sql.includes('GROUP BY cohort_week, week_offset'))!
    assert.include(sql.sql, 'channel = @channel')
    assert.notInclude(sql.sql, 'first_feature = @feature')
    assert.equal(sql.params!.channel, 'google')
  })

  test('overview: deviceTypes replace platforms, each with its label', async ({ assert }) => {
    const warehouse = bq([
      [
        'SELECT device_type, COUNT(*) AS people',
        [
          { device_type: 'phone', people: 80, sessions: 400 },
          { device_type: 'computer', people: 15, sessions: 60 },
          { device_type: 'unknown', people: 5, sessions: 9 },
        ],
      ],
    ])
    const a = await insightsOn(warehouse).overview(RANGE)
    if (!a.connected || !a.ready) throw new Error('not ready')
    assert.notProperty(a, 'platforms')
    assert.deepEqual(a.deviceTypes, [
      { deviceType: 'phone', label: 'Phone', people: 80, sessions: 400 },
      { deviceType: 'computer', label: 'Computer (PC or laptop)', people: 15, sessions: 60 },
      { deviceType: 'unknown', label: 'Not known', people: 5, sessions: 9 },
    ])
  })

  test('overview: without the device_type column in BigQuery, the device list is empty and the page still loads', async ({ assert }) => {
    const warehouse = new FakeWarehouse((sql) => {
      if (sql.includes('device_type')) throw Object.assign(new Error('Unrecognized name: device_type at [4:3]'), { code: 400 })
      return []
    })
    const a = await insightsOn(warehouse).overview(RANGE)
    if (!a.connected || !a.ready) throw new Error('not ready')
    assert.deepEqual(a.deviceTypes, [])
  })

  test('devices: every breakdown adds up to totalPeople', async ({ assert }) => {
    const warehouse = deviceRows([
      ['device_type', 'phone', 70],
      ['device_type', 'computer', 20],
      ['device_type', 'tablet', 5],
      ['device_type', 'unknown', 5],
      ['os', 'android', 55],
      ['os', 'ios', 15],
      ['os', 'windows', 20],
      ['os', 'linux', 5],
      ['os', 'other', 5],
      ['os_version', 'android 13', 30],
      ['os_version', 'android 14', 20],
      ['os_version', 'ios 17', 10],
      ['os_version', 'windows ?', 15],
      ['os_version', null, 25],
      ['model', 'SM-A125F', 20],
      ['model', 'sm-m315f', 10],
      ['model', 'RMX3085', 10],
      ['model', '~ios|phone|390x844', 10],
      ['model', '~windows|computer', 15],
      ['model', 'XT9999', 10],
      ['model', null, 25],
      ['browser', 'chrome 131', 50],
      ['browser', 'samsung 27', 10],
      ['browser', 'safari 17', 10],
      ['browser', 'in_app', 5],
      ['browser', null, 25],
      ['memory', '4', 40],
      ['memory', '8', 20],
      ['memory', '2', 5],
      ['memory', '0.5', 5],
      ['memory', null, 30],
      ['screen', '360x800', 40],
      ['screen', '390x844', 10],
      ['screen', '1080x1920', 25],
      ['screen', null, 25],
      ['reported', 'yes', 75],
      ['reported', 'no', 25],
      ['first_reported', '2026-11-18', 0, 0],
    ])
    const a = await insightsOn(warehouse).devices(RANGE)
    if (!a.connected || !a.ready) throw new Error('not ready')
    assert.deepInclude(a, { totalPeople: 100, reportedPeople: 75, firstReportedDate: '2026-11-18' })
    for (const key of ['deviceTypes', 'os', 'osVersions', 'brands', 'models', 'browsers', 'memory', 'screens'] as const) {
      assert.equal(a[key].reduce((sum, row) => sum + row.people, 0), 100, key)
      assert.equal(a[key].reduce((sum, row) => sum + row.sessions, 0), 300, key)
      assert.closeTo(a[key].reduce((sum, row) => sum + row.pct, 0), 100, 0.5, key)
    }
    assert.deepEqual(a.deviceTypes.map((d) => [d.label, d.people, d.pct]), [
      ['Phone', 70, 70],
      ['Computer (PC or laptop)', 20, 20],
      ['Tablet', 5, 5],
      ['Not known', 5, 5],
    ])
    assert.deepEqual(a.os.map((d) => d.label), ['Android', 'Windows', 'iOS', 'Linux', 'Other'])
    assert.deepEqual(a.osVersions.map((d) => d.label), ['Android 13', 'Android 14', 'Windows (version not known)', 'iOS 17', 'Not reported'])
    assert.deepEqual(a.models.map((d) => [d.label, d.people]), [
      ['Samsung Galaxy A12 (SM-A125F)', 20],
      ['Windows computer', 15],
      ['iPhone (390×844)', 10],
      ['realme 8 (RMX3085)', 10],
      ['Samsung Galaxy M31 (sm-m315f)', 10],
      ['XT9999', 10],
      ['Not reported', 25],
    ])
    assert.deepEqual(a.browsers.map((d) => d.label), ['Chrome 131', 'Safari 17', 'Samsung Internet 27', 'In-app browser', 'Not reported'])
    assert.deepEqual(a.memory.map((d) => [d.label, d.people]), [
      ['2 GB or less', 10],
      ['4 GB', 40],
      ['8 GB or more', 20],
      ['Not reported', 30],
    ])
    assert.deepEqual(a.screens.map((d) => d.label), ['360×800', '1080×1920', '390×844', 'Not reported'])
  })

  test('devices: brands sum model people and put iPhones under Apple', async ({ assert }) => {
    const warehouse = deviceRows([
      ['device_type', 'phone', 85],
      ['device_type', 'computer', 15],
      ['model', 'SM-A125F', 20],
      ['model', 'sm-m315f', 10],
      ['model', 'RMX3085', 10],
      ['model', '~ios|phone|390x844', 6],
      ['model', '~ios|tablet|820x1180', 4],
      ['model', '~macos|computer', 5],
      ['model', '~windows|computer', 10],
      ['model', 'XT9999', 10],
      ['model', null, 25],
      ['reported', 'yes', 75],
      ['reported', 'no', 25],
    ])
    const a = await insightsOn(warehouse).devices(RANGE)
    if (!a.connected || !a.ready) throw new Error('not ready')
    assert.deepEqual(a.brands.map((b) => [b.label, b.people, b.pct]), [
      ['Samsung', 30, 30],
      ['Apple', 15, 15],
      ['realme', 10, 10],
      ['Other / unknown', 20, 20],
      ['Not reported', 25, 25],
    ])
    assert.include(a.models.map((m) => m.label), 'iPad (820×1180)')
    assert.lengthOf(warehouse.queries, 1)
  })

  test('devices: models past 25 fold into Other', async ({ assert }) => {
    const models = Array.from({ length: 30 }, (_, i): [string, string | null, number] => ['model', `CODE-${String(i).padStart(2, '0')}`, 40 - i])
    const total = models.reduce((sum, m) => sum + m[2], 0)
    const warehouse = deviceRows([['device_type', 'phone', total + 7], ...models, ['model', null, 7], ['reported', 'yes', total], ['reported', 'no', 7]])
    const a = await insightsOn(warehouse).devices(RANGE)
    if (!a.connected || !a.ready) throw new Error('not ready')
    assert.lengthOf(a.models, 27)
    assert.deepEqual(a.models[0], { label: 'CODE-00', people: 40, pct: Math.round((40 / (total + 7)) * 1000) / 10, sessions: 120 })
    assert.deepEqual(a.models.slice(-2).map((m) => [m.label, m.people]), [
      ['Other', 15 + 14 + 13 + 12 + 11],
      ['Not reported', 7],
    ])
  })

  test('devices: a period without detail fields shows one Not reported row at 100%', async ({ assert }) => {
    const warehouse = deviceRows([
      ['device_type', 'phone', 9],
      ['device_type', 'computer', 1],
      ['os', 'android', 9],
      ['os', 'windows', 1],
      ['os_version', null, 10],
      ['model', null, 10],
      ['browser', null, 10],
      ['memory', null, 10],
      ['screen', null, 10],
      ['reported', 'no', 10],
      ['first_reported', null, 0, 0],
    ])
    const a = await insightsOn(warehouse).devices(RANGE)
    if (!a.connected || !a.ready) throw new Error('not ready')
    assert.deepInclude(a, { totalPeople: 10, reportedPeople: 0, firstReportedDate: null })
    for (const key of ['osVersions', 'brands', 'models', 'browsers', 'memory', 'screens'] as const) {
      assert.deepEqual(a[key], [{ label: 'Not reported', people: 10, pct: 100, sessions: 30 }], key)
    }
    assert.deepEqual(a.deviceTypes.map((d) => [d.label, d.pct]), [
      ['Phone', 90],
      ['Computer (PC or laptop)', 10],
    ])
  })

  test('devices: no people gives empty lists and pct 0, not NaN', async ({ assert }) => {
    const a = await insightsOn(deviceRows([['first_reported', null, 0, 0]])).devices(RANGE)
    if (!a.connected || !a.ready) throw new Error('not ready')
    assert.deepInclude(a, { totalPeople: 0, reportedPeople: 0, firstReportedDate: null })
    for (const key of ['deviceTypes', 'os', 'osVersions', 'brands', 'models', 'browsers', 'memory', 'screens'] as const) assert.deepEqual(a[key], [], key)
    assert.notInclude(JSON.stringify(a), 'NaN')
  })

  test('devices: before the device columns reach BigQuery, the tab says "not ready" instead of failing', async ({ assert }) => {
    const warehouse = new FakeWarehouse(() => {
      throw Object.assign(new Error('Unrecognized name: device_model at [12:7]'), { code: 400 })
    })
    const a = await insightsOn(warehouse).devices(RANGE)
    assert.deepInclude(a, { connected: true, ready: false })
    if (!a.connected || a.ready) return
    assert.include(a.message, 'analytics:bq-setup --apply')
  })

  test('health: freshness flags anything older than 26 hours', async ({ assert }) => {
    const now = Date.now()
    const warehouse = bq([
      [
        "SELECT 'events_raw' AS source",
        [
          { source: 'events_raw', last_at: { value: new Date(now - 3_600_000).toISOString() } },
          { source: 'm_sessions', last_at: { value: new Date(now - 30 * 3_600_000).toISOString() } },
          { source: 'identities', last_at: null },
        ],
      ],
      ["kind = 'web_vital'", [{ name: 'LCP', events: 40, p75: 2512.4, poor_share: 0.125 }]],
    ])
    const a = await insightsOn(warehouse).health(RANGE)
    if (!a.connected || !a.ready) throw new Error('not ready')
    assert.deepEqual(a.freshness.map((f) => [f.source, f.stale]), [
      ['events_raw', false],
      ['m_sessions', true],
      ['identities', true],
    ])
    assert.deepInclude(a.vitals[0], { name: 'LCP', p75: 2512, poorShare: 12.5 })
  })

  test('health: app errors and quiz submit failures split by device type and OS version', async ({ assert }) => {
    const warehouse = bq([
      [
        "kind = 'failure'",
        [
          { device_type: 'phone', os: 'android', os_version: '13', events: 40, users: 12 },
          { device_type: 'phone', os: 'android', os_version: null, events: 25, users: 9 },
          { device_type: 'computer', os: 'windows', os_version: '11', events: 3, users: 1 },
        ],
      ],
      ["kind = 'error' AND event_date BETWEEN CAST(@from_day AS DATE) AND CAST(@to_day AS DATE) GROUP BY device_type", [{ device_type: 'tablet', os: 'ios', os_version: '17', events: 5, users: 2 }]],
    ])
    const a = await insightsOn(warehouse).health(RANGE)
    if (!a.connected || !a.ready) throw new Error('not ready')
    assert.deepEqual(a.failuresByDevice, [
      { deviceType: 'phone', os: 'android', osVersion: '13', label: 'Android 13', events: 40, users: 12 },
      { deviceType: 'phone', os: 'android', osVersion: null, label: 'Android (version not known)', events: 25, users: 9 },
      { deviceType: 'computer', os: 'windows', osVersion: '11', label: 'Windows 11', events: 3, users: 1 },
    ])
    assert.deepEqual(a.errorsByDevice, [{ deviceType: 'tablet', os: 'ios', osVersion: '17', label: 'iOS 17', events: 5, users: 2 }])
    const sql = warehouse.sql.find((q) => q.includes("kind = 'failure'"))!
    // The top 15 of each device type, so the page's device-type filter has rows for each.
    assert.include(sql, 'QUALIFY ROW_NUMBER() OVER (PARTITION BY device_type ORDER BY events DESC, os, os_version) <= 15')
  })

  test('health: before m_health_daily has the device columns, the device splits are empty and the rest still loads', async ({ assert }) => {
    const warehouse = new FakeWarehouse((sql) => {
      if (sql.includes('os_version')) throw Object.assign(new Error('Unrecognized name: os_version at [1:30]'), { code: 400 })
      if (sql.includes("kind = 'web_vital'") && sql.includes("name = 'LCP'") === false) return [{ name: 'LCP', events: 4, p75: 2000, poor_share: 0 }]
      return []
    })
    const a = await insightsOn(warehouse).health(RANGE)
    if (!a.connected || !a.ready) throw new Error('not ready')
    assert.deepEqual(a.failuresByDevice, [])
    assert.deepEqual(a.errorsByDevice, [])
    assert.lengthOf(a.vitals, 1)
  })
})

test.group('Product insights: SQL (MUL-152)', () => {
  const pages = () => [
    Q.activeDailySql(r),
    Q.activeTotalsSql(r),
    Q.signupsDailySql(r),
    Q.activationSql(r),
    Q.weeklyTrendSql(r),
    Q.deviceTypesSql(r),
    Q.devicesSql(r),
    Q.screensSql(r),
    Q.screenUsersSql(r),
    Q.dwellSql(r),
    Q.pathsSql(r),
    Q.featuresSql(r),
    Q.featureRetentionSql(r),
    Q.funnelStepsSql(r, 'channel', 6),
    Q.dropoffSegmentsSql(r),
    Q.dropoffLearnersSql(r),
    Q.retentionSql(r, { basis: 'signup', channel: 'x', feature: 'y' }),
    ...Object.values(Q.healthSql(r)),
  ]

  test('pages read the modelled tables, never the raw events (DESIGN §9)', ({ assert }) => {
    for (const sql of pages()) assert.notInclude(sql, 'events_raw', sql)
    assert.include(Q.freshnessSql(r), "event_date >= DATE_SUB(CURRENT_DATE('Asia/Kolkata'), INTERVAL 3 DAY)")
  })

  test('the Health device splits count people by merging the daily sketches, never by summing days', ({ assert }) => {
    for (const sql of [Q.healthSql(r).errorsByDevice, Q.healthSql(r).failuresByDevice]) {
      assert.include(sql, 'HLL_COUNT.MERGE(users_hll) AS users')
      assert.notInclude(sql, 'SUM(users)')
    }
  })

  test('no window aggregates a SELECT alias (BigQuery reads it as an aggregate of an aggregate)', ({ assert }) => {
    // 1 Dec 2026: `SUM(events) AS events … QUALIFY ROW_NUMBER() OVER (… ORDER BY SUM(events) …)`
    // passed every unit test and was refused by the production dry run (analytics:check-sql).
    for (const sql of pages()) {
      const aliases = new Set([...sql.matchAll(/\bAS (\w+)/gi)].map((m) => m[1].toLowerCase()))
      for (const [, window] of sql.matchAll(/OVER \(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
        for (const [, fn, arg] of window.matchAll(/\b(SUM|COUNT|MAX|MIN|AVG)\((\w+)\)/gi)) {
          assert.isFalse(aliases.has(arg.toLowerCase()), `${fn}(${arg}) inside OVER(…) re-aggregates the alias ${arg}: ${sql.slice(0, 120)}`)
        }
      }
    }
  })

  test('values are parameters, never spliced in', ({ assert }) => {
    const sql = Q.retentionSql(r, { basis: "x' OR TRUE --", channel: 'a', feature: 'b' })
    assert.notInclude(sql, "x' OR TRUE")
    assert.include(Q.dropoffSegmentsSql(r), 'funnel = @funnel')
    assert.include(Q.dropoffSegmentsSql(r), 'b.steps_reached = @reached')
  })

  test('funnels count each person once, at their furthest run in the period', ({ assert }) => {
    const sql = Q.funnelStepsSql(r, null, 6)
    assert.include(sql, 'ORDER BY steps_reached DESC, start_date DESC LIMIT 1)[OFFSET(0)] AS b')
    assert.include(sql, 'GROUP BY funnel, person')
    assert.include(sql, 'COUNTIF(b.steps_reached > k) AS users')
    assert.include(sql, 'GENERATE_ARRAY(0, 5)')
    assert.include(Q.funnelStepsPrevSql(r, 6), 'WHERE start_date BETWEEN CAST(@prev_from AS DATE) AND CAST(@prev_to AS DATE)')
  })

  test('devices: each person counts once, under the device they used most (ties: the latest)', ({ assert }) => {
    for (const sql of [Q.devicesSql(r), Q.deviceTypesSql(r)]) {
      assert.include(sql, 'FROM `test-project-123.product_analytics.m_sessions`')
      assert.include(sql, 'WHERE session_date BETWEEN CAST(@from_day AS DATE) AND CAST(@to_day AS DATE)')
      assert.include(sql, 'QUALIFY ROW_NUMBER() OVER (PARTITION BY person ORDER BY n DESC, last_at DESC) = 1')
    }
    const sql = Q.devicesSql(r)
    // The details: the most used reported set on that device.
    assert.include(sql, 'WHERE s.reported')
    for (const d of ['device_type', 'os', 'os_version', 'model', 'browser', 'memory', 'screen', 'reported', 'first_reported']) assert.include(sql, `'${d}'`)
  })

  test('the learner drop-off list carries teachers-dashboard ids only', ({ assert }) => {
    const sql = Q.dropoffLearnersSql(r)
    assert.include(sql, 'LEFT JOIN `test-project-123.product_analytics.identities` i ON i.appspot_id = b.user_id')
    assert.notMatch(sql, /SELECT[^;]*\bb\.user_id\s*,/)
    assert.include(sql, 'LIMIT 50')
  })

  test('ranges and changes', ({ assert }) => {
    assert.deepEqual(Q.dayRange(30, '2026-11-22'), { from: '2026-10-24', to: '2026-11-22', prevFrom: '2026-09-24', prevTo: '2026-10-23', days: 30 })
    assert.equal(change(120, 100), 20)
    assert.isNull(change(5, 0))
    assert.equal(change(0, 0), 0)
  })
})
