import { test } from '@japa/runner'
import { readLearnerDevices, summariseDevices, type DeviceSessionRow } from '#services/tutor/learner_devices'

const NAMES = new Map([['sm-a125f', { brand: 'Samsung', name: 'Galaxy A12' }]])
const T = Date.parse('2026-11-30T10:00:00Z')
const H = 3_600_000

const phone = { os: 'android', browser: 'chrome', viewport_w: 360, os_version: '13', device_model: 'SM-A125F', browser_version: '131', screen_w: 360, screen_h: 800, dpr: 2, device_memory: 4, cpu_cores: 8, touch: true }
const row = (info: DeviceSessionRow['device_info'], at: number, extra: Partial<DeviceSessionRow> = {}): DeviceSessionRow => ({ device_info: info, device: 'web', app_version: '1.4.0', last_heartbeat: at, ...extra })

test.group('Learner profile: devices (design/device-insights §7.7)', () => {
  test('one line per device, newest first, at most five', ({ assert }) => {
    const rows = [
      row(phone, T - 5 * H),
      row({ ...phone, browser_version: '130' }, T - 30 * H, { app_version: '1.3.9' }),
      row({ os: 'windows', browser: 'edge', viewport_w: 1366, os_version: '11', browser_version: '131', screen_w: 1366, screen_h: 768, device_memory: 8, touch: false }, T - 1 * H),
      ...['firefox', 'samsung', 'opera', 'safari'].map((browser, i) => row({ os: 'android', browser, os_version: '12' }, T - (50 + i) * H)),
    ]
    const devices = summariseDevices(rows, NAMES)
    assert.lengthOf(devices, 5)
    assert.deepEqual(
      devices.map((d) => d.label),
      [
        'Computer (PC or laptop) · Windows 11 · Edge 131 · 768×1366 · 8 GB',
        'Samsung Galaxy A12 · Android 13 · Chrome 131 · 360×800 · 4 GB',
        'Android 12 · Firefox',
        'Android 12 · Samsung Internet',
        'Android 12 · Opera',
      ]
    )
    // The phone's two sessions are one device: the newest values win.
    assert.deepEqual(devices[1], {
      device: 'web',
      appVersion: '1.4.0',
      lastSeen: new Date(T - 5 * H).toISOString(),
      label: 'Samsung Galaxy A12 · Android 13 · Chrome 131 · 360×800 · 4 GB',
      deviceType: 'phone',
      os: 'android',
      osVersion: '13',
      browser: 'chrome',
      browserVersion: '131',
      screen: '360×800',
      memoryGb: 4,
    })
    assert.equal(devices[0].deviceType, 'computer')
  })

  test('the label is built from the parts that exist; Apple devices by their kind', ({ assert }) => {
    const [iphone] = summariseDevices([row({ os: 'ios', browser: 'safari', os_version: '17.5', browser_version: '17', screen_w: 390, screen_h: 844, touch: true }, T)], NAMES)
    assert.equal(iphone.label, 'iPhone · iOS 17.5 · Safari 17 · 390×844')
    assert.equal(iphone.deviceType, 'phone')
    const [unknownCode] = summariseDevices([row({ os: 'android', device_model: 'XT2041-3', viewport_w: 400 }, T)], NAMES)
    assert.equal(unknownCode.label, 'XT2041-3 · Android')
    assert.isNull(unknownCode.screen)
    assert.isNull(unknownCode.memoryGb)
    const [bare] = summariseDevices([row({ os: 'linux', viewport_w: 1400 }, T)], NAMES)
    assert.equal(bare.label, 'Computer (PC or laptop) · Linux')
  })

  test('device_info as JSON text or as an object (mysql2 parses JSON columns); a missing key is null', ({ assert }) => {
    const a = summariseDevices([row(JSON.stringify(phone), T)], NAMES)
    const b = summariseDevices([row(phone, T)], NAMES)
    assert.deepEqual(a, b)
    // teachers-dashboard leaves invalid or missing keys out.
    const [partial] = summariseDevices([row({ os: 'android', os_version: '14' }, T)], NAMES)
    assert.deepInclude(partial, { os: 'android', osVersion: '14', browser: null, browserVersion: null, screen: null, memoryGb: null, deviceType: 'unknown' })
  })

  test('a malformed JSON row is skipped', ({ assert }) => {
    const devices = summariseDevices([row('{"os":"android",', T), row(phone, T - H)], NAMES)
    assert.lengthOf(devices, 1)
    assert.equal(devices[0].osVersion, '13')
  })

  test('once a device has details, the plain lines (sessions before the update or while opted out) are left out', ({ assert }) => {
    const devices = summariseDevices([row(phone, T - H), row(null, T - 30 * H, { device: 'web', app_version: '1.3.0' }), row(null, T, { device: 'web', app_version: '1.4.0' })], NAMES)
    assert.deepEqual(
      devices.map((d) => d.label),
      ['Samsung Galaxy A12 · Android 13 · Chrome 131 · 360×800 · 4 GB']
    )
  })

  test('rows without device_info keep today’s shape (device · app version, no label)', ({ assert }) => {
    const devices = summariseDevices(
      [row(null, T, { device: 'web', app_version: '1.2.0' }), row(null, T - H, { device: 'web', app_version: '1.2.0' }), row(null, T - 2 * H, { device: 'android', app_version: null }), row({}, T - 3 * H, { device: 'ios', app_version: '1.1.0' })],
      NAMES
    )
    assert.deepEqual(
      devices.map((d) => [d.device, d.appVersion, d.label]),
      [
        ['web', '1.2.0', null],
        ['android', null, null],
        ['ios', '1.1.0', null],
      ]
    )
    assert.deepInclude(devices[0], { deviceType: null, os: null, screen: null, lastSeen: new Date(T).toISOString() })
  })

  test('hostile values are dropped, never shown', ({ assert }) => {
    const [d] = summariseDevices([row({ ...phone, device_model: '<img>', browser: '<script>', os: 'ANDROID', os_version: '13; DROP', screen_w: -1, device_memory: 'lots', touch: 'yes' }, T)], NAMES)
    assert.deepInclude(d, { os: null, osVersion: null, browser: null, screen: null, memoryGb: null })
    assert.notInclude(JSON.stringify(d), '<')
    // The phone number-like model never reaches the page either.
    const [p] = summariseDevices([row({ os: 'android', device_model: '9876543210' }, T)], NAMES)
    assert.notInclude(JSON.stringify(p), '9876543210')
  })

  test('reading: production without the device_info column uses today’s query, untouched', async ({ assert }) => {
    const calls: string[] = []
    const devices = await readLearnerDevices(7, T - 30 * 24 * H, {
      hasDeviceInfo: async () => false,
      recentRows: async () => {
        calls.push('recent')
        return []
      },
      legacy: async () => {
        calls.push('legacy')
        return [{ device: 'web', appVersion: '1.0.0', lastSeen: null }]
      },
      names: async () => NAMES,
    })
    assert.deepEqual(calls, ['legacy'])
    assert.deepEqual(devices, [{ device: 'web', appVersion: '1.0.0', lastSeen: null }])
  })

  test('reading: with the column, the last 30 days are summarised with model names; nothing recent falls back to today’s query', async ({ assert }) => {
    const looked: string[][] = []
    const io = (rows: DeviceSessionRow[]) => ({
      hasDeviceInfo: async () => true,
      recentRows: async (userId: number, since: number) => {
        assert.equal(userId, 7)
        assert.equal(since, T - 30 * 24 * H)
        return rows
      },
      legacy: async () => [{ device: 'android', appVersion: '0.9', lastSeen: null }],
      names: async (models: (string | null | undefined)[]) => {
        looked.push(models.filter((m): m is string => !!m))
        return NAMES
      },
    })
    const devices = await readLearnerDevices(7, T - 30 * 24 * H, io([row(phone, T)]))
    assert.equal((devices[0] as { label?: string }).label, 'Samsung Galaxy A12 · Android 13 · Chrome 131 · 360×800 · 4 GB')
    assert.deepEqual(looked, [['SM-A125F']])
    assert.deepEqual(await readLearnerDevices(7, T - 30 * 24 * H, io([])), [{ device: 'android', appVersion: '0.9', lastSeen: null }])
  })
})
