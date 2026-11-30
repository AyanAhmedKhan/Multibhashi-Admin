/**
 * The device type rule (design/device-insights §7.3), written twice: as a BigQuery CASE for the
 * session model (m_sessions.device_type) and as a TypeScript twin for the learner profile, which
 * reads student_sessions.device_info from MySQL. Both are covered by the same unit test cases;
 * change them together.
 *
 *   android / ios       shorter screen side < 600 → phone, else tablet;
 *                       no screen size: viewport < 600 → phone, else tablet.
 *   windows / macos / chromeos → computer (a Windows tablet counts as a computer).
 *   linux               touch and shorter side < 600 → phone, touch and < 1100 → tablet, else computer;
 *                       no touch or screen data: viewport < 600 → phone, < 1025 → tablet, else computer.
 *   anything else, or nothing to go on → unknown.
 */

export type DeviceType = 'phone' | 'tablet' | 'computer' | 'unknown'

/** The device details the app sends in every event's context (design/device-insights §7.1). */
export const DEVICE_FIELDS = ['os_version', 'device_model', 'browser_version', 'screen_w', 'screen_h', 'dpr', 'device_memory', 'cpu_cores', 'touch'] as const

export const PHONE_SHORT_SIDE = 600
export const LINUX_TABLET_SHORT_SIDE = 1100
export const VIEWPORT_TABLET_MAX = 1025

export const DEVICE_TYPE_LABELS: Record<DeviceType, string> = {
  phone: 'Phone',
  tablet: 'Tablet',
  computer: 'Computer (PC or laptop)',
  unknown: 'Not known',
}

/** The app's os and browser values (parseUserAgent), as people read them. */
export const OS_LABELS: Record<string, string> = { android: 'Android', ios: 'iOS', windows: 'Windows', macos: 'macOS', chromeos: 'ChromeOS', linux: 'Linux', other: 'Other' }
export const BROWSER_LABELS: Record<string, string> = {
  chrome: 'Chrome',
  samsung: 'Samsung Internet',
  safari: 'Safari',
  firefox: 'Firefox',
  edge: 'Edge',
  opera: 'Opera',
  in_app: 'In-app browser',
  other: 'Other browser',
}

const MOBILE_OS = ['android', 'ios']
const COMPUTER_OS = ['windows', 'macos', 'chromeos']

const finite = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v)

export function deviceType(x: { os: string | null; screenW: number | null; screenH: number | null; touch: boolean | null; viewportW: number | null }): DeviceType {
  const os = (x.os ?? '').toLowerCase()
  // Like BigQuery's LEAST: null unless both sides are known.
  const short = finite(x.screenW) && finite(x.screenH) ? Math.min(x.screenW, x.screenH) : null
  const vw = finite(x.viewportW) ? x.viewportW : null
  if (MOBILE_OS.includes(os)) {
    if (short !== null) return short < PHONE_SHORT_SIDE ? 'phone' : 'tablet'
    if (vw !== null) return vw < PHONE_SHORT_SIDE ? 'phone' : 'tablet'
    return 'unknown'
  }
  if (COMPUTER_OS.includes(os)) return 'computer'
  if (os === 'linux') {
    if (typeof x.touch === 'boolean' && short !== null) {
      if (x.touch && short < PHONE_SHORT_SIDE) return 'phone'
      if (x.touch && short < LINUX_TABLET_SHORT_SIDE) return 'tablet'
      return 'computer'
    }
    if (vw !== null) return vw < PHONE_SHORT_SIDE ? 'phone' : vw < VIEWPORT_TABLET_MAX ? 'tablet' : 'computer'
    return 'unknown'
  }
  return 'unknown'
}

const list = (items: string[]) => items.map((s) => `'${s}'`).join(', ')

/** The same rule as a BigQuery CASE over column expressions (trusted SQL text, never user input). */
export function deviceTypeSql(c: { os: string; screenW: string; screenH: string; touch: string; viewportW: string }) {
  const os = `LOWER(${c.os})`
  const short = `LEAST(${c.screenW}, ${c.screenH})`
  const vw = c.viewportW
  return `CASE
    WHEN ${os} IN (${list(MOBILE_OS)}) THEN CASE
      WHEN ${short} IS NOT NULL THEN IF(${short} < ${PHONE_SHORT_SIDE}, 'phone', 'tablet')
      WHEN ${vw} IS NOT NULL THEN IF(${vw} < ${PHONE_SHORT_SIDE}, 'phone', 'tablet')
      ELSE 'unknown' END
    WHEN ${os} IN (${list(COMPUTER_OS)}) THEN 'computer'
    WHEN ${os} = 'linux' THEN CASE
      WHEN ${c.touch} IS NOT NULL AND ${short} IS NOT NULL THEN CASE
        WHEN ${c.touch} AND ${short} < ${PHONE_SHORT_SIDE} THEN 'phone'
        WHEN ${c.touch} AND ${short} < ${LINUX_TABLET_SHORT_SIDE} THEN 'tablet'
        ELSE 'computer' END
      WHEN ${vw} IS NOT NULL THEN CASE
        WHEN ${vw} < ${PHONE_SHORT_SIDE} THEN 'phone'
        WHEN ${vw} < ${VIEWPORT_TABLET_MAX} THEN 'tablet'
        ELSE 'computer' END
      ELSE 'unknown' END
    ELSE 'unknown'
  END`
}
