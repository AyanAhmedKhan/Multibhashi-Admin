import { test } from '@japa/runner'
import {
  DEVICE_TYPE_LABELS,
  LINUX_TABLET_SHORT_SIDE,
  PHONE_SHORT_SIDE,
  VIEWPORT_TABLET_MAX,
  deviceType,
  deviceTypeSql,
  type DeviceType,
} from '#services/product_analytics/device_type'

type In = Parameters<typeof deviceType>[0]
const none: In = { os: null, screenW: null, screenH: null, touch: null, viewportW: null }
const of = (x: Partial<In>): In => ({ ...none, ...x })

test.group('Device type rule (design/device-insights §7.3)', () => {
  test('the table of cases', ({ assert }) => {
    const cases: [Partial<In>, DeviceType][] = [
      [{ os: 'android', screenW: 360, screenH: 800 }, 'phone'],
      [{ os: 'android', screenW: 800, screenH: 1280 }, 'tablet'],
      // Stored portrait, but a landscape pair is read by its shorter side too.
      [{ os: 'android', screenW: 800, screenH: 360 }, 'phone'],
      [{ os: 'android', viewportW: 412 }, 'phone'],
      [{ os: 'ios', viewportW: 820 }, 'tablet'],
      [{ os: 'ios', screenW: 390, screenH: 844, viewportW: 1000 }, 'phone'],
      [{ os: 'windows', screenW: 1920, screenH: 1080 }, 'computer'],
      [{ os: 'windows', screenW: 360, screenH: 800, touch: true, viewportW: 360 }, 'computer'],
      [{ os: 'macos' }, 'computer'],
      [{ os: 'chromeos', viewportW: 400 }, 'computer'],
      [{ os: 'linux', touch: true, screenW: 360, screenH: 800 }, 'phone'],
      [{ os: 'linux', touch: true, screenW: 800, screenH: 1280 }, 'tablet'],
      [{ os: 'linux', touch: true, screenW: 1200, screenH: 1920 }, 'computer'],
      [{ os: 'linux', touch: false, screenW: 360, screenH: 800 }, 'computer'],
      [{ os: 'linux', viewportW: 700 }, 'tablet'],
      [{ os: 'linux', viewportW: 500 }, 'phone'],
      [{ os: 'linux', viewportW: 1400 }, 'computer'],
      [{ os: null, screenW: 360, screenH: 800, viewportW: 360 }, 'unknown'],
      [{ os: 'other', viewportW: 360 }, 'unknown'],
      // Nothing to go on: not classified.
      [{ os: 'android' }, 'unknown'],
      [{ os: 'linux' }, 'unknown'],
      // Case does not matter.
      [{ os: 'Android', viewportW: 360 }, 'phone'],
    ]
    for (const [input, expected] of cases) assert.equal(deviceType(of(input)), expected, JSON.stringify(input))
  })

  test('thresholds sit exactly at the spec values', ({ assert }) => {
    assert.equal(PHONE_SHORT_SIDE, 600)
    assert.equal(LINUX_TABLET_SHORT_SIDE, 1100)
    assert.equal(VIEWPORT_TABLET_MAX, 1025)
    assert.equal(deviceType(of({ os: 'android', screenW: 599, screenH: 900 })), 'phone')
    assert.equal(deviceType(of({ os: 'android', screenW: 600, screenH: 900 })), 'tablet')
    assert.equal(deviceType(of({ os: 'linux', touch: true, screenW: 1099, screenH: 1500 })), 'tablet')
    assert.equal(deviceType(of({ os: 'linux', viewportW: 1024 })), 'tablet')
    assert.equal(deviceType(of({ os: 'linux', viewportW: 1025 })), 'computer')
  })

  test('labels', ({ assert }) => {
    assert.deepEqual(DEVICE_TYPE_LABELS, { phone: 'Phone', tablet: 'Tablet', computer: 'Computer (PC or laptop)', unknown: 'Not known' })
  })

  test('the BigQuery twin uses the same thresholds over the column expressions given', ({ assert }) => {
    const sql = deviceTypeSql({ os: 's.os', screenW: 's.screen_w', screenH: 's.screen_h', touch: 's.touch', viewportW: 's.vw' })
    for (const n of [PHONE_SHORT_SIDE, LINUX_TABLET_SHORT_SIDE, VIEWPORT_TABLET_MAX]) assert.include(sql, `< ${n}`)
    assert.match(sql, /^CASE/)
    assert.match(sql, /END$/)
    assert.include(sql, "LOWER(s.os) IN ('android', 'ios')")
    assert.include(sql, "LOWER(s.os) IN ('windows', 'macos', 'chromeos')")
    assert.include(sql, "LOWER(s.os) = 'linux'")
    assert.include(sql, 'LEAST(s.screen_w, s.screen_h)')
    assert.include(sql, 's.touch')
    assert.include(sql, 's.vw')
    for (const t of ['phone', 'tablet', 'computer', 'unknown']) assert.include(sql, `'${t}'`)
    assert.notMatch(sql, /undefined|NaN/)
  })
})
