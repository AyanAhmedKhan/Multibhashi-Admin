/**
 * The device details' sanitising rules (design/device-insights §7.1, the plan's Global
 * constraints), the same as the app (src/lib/analytics/device.js), the collector and
 * teachers-dashboard. The console applies them again to whatever it reads back
 * (student_sessions.device_info), so nothing odd reaches a page: anything that fails a rule is
 * null, never an error.
 */

export const DEVICE_MODEL_RE = /^[A-Za-z0-9 ._()+\-/]{1,64}$/
const VERSION_RE = /^[0-9.]{1,16}$/

// The app and the collector's rules for phone- and e-mail-like text (src/lib/analytics/validate.js).
const PHONE_RUN = /\+?\d{10,}/
const PHONE_SPACED = /^\+?[\d\s().-]+$/
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/

/** True for text that looks like a phone number or an e-mail address. */
export function looksPersonal(value: string) {
  if (PHONE_RUN.test(value) || EMAIL.test(value)) return true
  return PHONE_SPACED.test(value) && value.replace(/\D/g, '').length >= 10
}

/** A model code as the app would send it, trimmed; null when it fails the rules. */
export function cleanModel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  return DEVICE_MODEL_RE.test(v) && !looksPersonal(v) ? v : null
}

export const cleanVersion = (raw: unknown): string | null => (typeof raw === 'string' && VERSION_RE.test(raw) ? raw : null)

// [min, max, whole number?]
const RANGES = {
  screen_w: [100, 10000, true],
  screen_h: [100, 10000, true],
  dpr: [0.5, 10, false],
  device_memory: [0.25, 1024, false],
  cpu_cores: [1, 1024, true],
  viewport_w: [0, 20000, true],
} as const

function cleanNumber(key: keyof typeof RANGES, raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
  const [min, max, whole] = RANGES[key]
  const v = whole ? Math.round(raw) : key === 'dpr' ? Math.round(raw * 10) / 10 : raw
  return v >= min && v <= max ? v : null
}

const OS_VALUES = ['android', 'ios', 'windows', 'macos', 'chromeos', 'linux', 'other']

export interface DeviceInfo {
  os: string | null
  browser: string | null
  viewport_w: number | null
  os_version: string | null
  device_model: string | null
  browser_version: string | null
  screen_w: number | null
  screen_h: number | null
  dpr: number | null
  device_memory: number | null
  cpu_cores: number | null
  touch: boolean | null
}

/**
 * student_sessions.device_info (teachers-dashboard): the nine device fields plus os, browser and
 * viewport_w. Every key present, each valid or null; anything else is ignored.
 */
export function sanitizeDeviceInfo(raw: unknown): DeviceInfo {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return {
    os: typeof r.os === 'string' && OS_VALUES.includes(r.os) ? r.os : null,
    browser: typeof r.browser === 'string' && /^[a-z_]{1,32}$/.test(r.browser) ? r.browser : null,
    viewport_w: cleanNumber('viewport_w', r.viewport_w),
    os_version: cleanVersion(r.os_version),
    device_model: cleanModel(r.device_model),
    browser_version: cleanVersion(r.browser_version),
    screen_w: cleanNumber('screen_w', r.screen_w),
    screen_h: cleanNumber('screen_h', r.screen_h),
    dpr: cleanNumber('dpr', r.dpr),
    device_memory: cleanNumber('device_memory', r.device_memory),
    cpu_cores: cleanNumber('cpu_cores', r.cpu_cores),
    touch: typeof r.touch === 'boolean' ? r.touch : null,
  }
}
