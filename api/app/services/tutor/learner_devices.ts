import db from '@adonisjs/lucid/services/db'
import { columnExists } from '#helpers/schema'
import { sanitizeDeviceInfo, type DeviceInfo } from '#helpers/device_details'
import { BROWSER_LABELS, DEVICE_TYPE_LABELS, OS_LABELS, deviceType, type DeviceType } from '#services/product_analytics/device_type'
import { deviceName, lookupDeviceNames, type DeviceNames } from '#services/device_names'

/**
 * Each learner's devices on their profile (design/device-insights §7.7). teachers-dashboard
 * stores the app's device details on each session start in student_sessions.device_info (JSON),
 * once its migration has run in production. Until then, and for learners who opted out of
 * analytics (they send none), the profile shows today's device / app version lines.
 */

/** A student_sessions row as the profile reads it. */
export interface DeviceSessionRow {
  device_info: string | Record<string, unknown> | null
  device: string | null
  app_version: string | null
  last_heartbeat: number | string | null
}

/** Today's line: student_sessions.device (web | ios | android | unknown) and the app version. */
export interface LegacyDevice {
  device: unknown
  appVersion: unknown
  lastSeen: string | null
}

export interface LearnerDevice {
  device: string | null
  appVersion: string | null
  lastSeen: string | null
  /** "Samsung Galaxy A12 · Android 13 · Chrome 131 · 720×1600 · 4 GB"; null without device_info. */
  label: string | null
  deviceType: DeviceType | null
  os: string | null
  osVersion: string | null
  browser: string | null
  browserVersion: string | null
  /** Short side × long side, CSS px. */
  screen: string | null
  memoryGb: number | null
}

export const MAX_DEVICES = 5

/** The row's device_info, parsed and sanitised; null when absent, malformed (undefined) or empty. */
function infoOf(raw: DeviceSessionRow['device_info']): DeviceInfo | null | undefined {
  if (raw === null || raw === undefined || raw === '') return null
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  const info = sanitizeDeviceInfo(value)
  return Object.values(info).some((v) => v !== null) ? info : null
}

const heartbeat = (v: DeviceSessionRow['last_heartbeat']) => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** The first non-null value of a field, newest row first. */
const first = <K extends keyof DeviceInfo>(infos: DeviceInfo[], key: K): DeviceInfo[K] | null => infos.find((i) => i[key] !== null)?.[key] ?? null

function describe(infos: DeviceInfo[], names: DeviceNames) {
  const os = first(infos, 'os')
  const osVersion = first(infos, 'os_version')
  const model = first(infos, 'device_model')
  const browser = first(infos, 'browser')
  const browserVersion = first(infos, 'browser_version')
  const w = first(infos, 'screen_w')
  const h = first(infos, 'screen_h')
  const memoryGb = first(infos, 'device_memory')
  const type = deviceType({ os, screenW: w, screenH: h, touch: first(infos, 'touch'), viewportW: first(infos, 'viewport_w') })
  const screen = w !== null && h !== null ? `${Math.min(w, h)}×${Math.max(w, h)}` : null
  // Apple hides the model: an iPhone or iPad by its kind. Without a model, the device type.
  const kind =
    deviceName(model, names) ??
    (os === 'ios' ? (type === 'tablet' ? 'iPad' : type === 'phone' ? 'iPhone' : 'iPhone or iPad') : type !== 'unknown' ? DEVICE_TYPE_LABELS[type] : null)
  const osPart = os && os !== 'other' ? [OS_LABELS[os] ?? os, osVersion].filter(Boolean).join(' ') : null
  const browserPart = browser && browser !== 'other' ? [BROWSER_LABELS[browser] ?? browser, browserVersion?.split('.')[0]].filter(Boolean).join(' ') : null
  const parts = [kind, osPart, browserPart, screen, memoryGb !== null ? `${memoryGb} GB` : null].filter((p): p is string => !!p)
  return {
    label: parts.length ? parts.join(' · ') : null,
    deviceType: type,
    os,
    osVersion,
    browser,
    browserVersion,
    screen,
    memoryGb,
  }
}

/**
 * One line per device, newest heartbeat first, at most five. Rows with device_info group by
 * (model, OS, OS version, browser), each field the newest non-null value of the group; every
 * value is sanitised again on the way out (a bad one is dropped). Rows without it keep today's
 * shape, grouped by (device, app version), with label null. A malformed row is skipped.
 */
export function summariseDevices(rows: DeviceSessionRow[], names: DeviceNames): LearnerDevice[] {
  const groups = new Map<string, { at: number; rows: DeviceSessionRow[]; infos: DeviceInfo[] }>()
  const sorted = [...rows].sort((a, b) => heartbeat(b.last_heartbeat) - heartbeat(a.last_heartbeat))
  for (const r of sorted) {
    const info = infoOf(r.device_info)
    if (info === undefined) continue
    const key = info
      ? JSON.stringify(['info', info.device_model?.toLowerCase() ?? null, info.os, info.os_version, info.browser])
      : JSON.stringify(['legacy', r.device ?? null, r.app_version ?? null])
    const g = groups.get(key) ?? { at: heartbeat(r.last_heartbeat), rows: [], infos: [] }
    g.rows.push(r)
    if (info) g.infos.push(info)
    groups.set(key, g)
  }
  // Once a device has details, the plain lines (sessions from before the app update, or while
  // opted out) would show the same phone twice and take places from the five.
  const all = [...groups.values()]
  const detailed = all.filter((g) => g.infos.length)
  return (detailed.length ? detailed : all)
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_DEVICES)
    .map((g) => {
      const newest = g.rows[0]
      const base = {
        device: newest.device ?? null,
        appVersion: newest.app_version ?? null,
        lastSeen: g.at ? new Date(g.at).toISOString() : null,
      }
      if (!g.infos.length) return { ...base, label: null, deviceType: null, os: null, osVersion: null, browser: null, browserVersion: null, screen: null, memoryGb: null }
      return { ...base, ...describe(g.infos, names) }
    })
}

export interface DeviceReads {
  /** Whether student_sessions.device_info exists in this database. */
  hasDeviceInfo: () => Promise<boolean>
  /** The learner's sessions since `since` (epoch ms) with device_info. */
  recentRows: (userId: number, since: number) => Promise<DeviceSessionRow[]>
  /** Today's lines: device and app version, all time. */
  legacy: (userId: number) => Promise<LegacyDevice[]>
  names: (models: (string | null | undefined)[]) => Promise<DeviceNames>
}

const legacyLines = async (userId: number): Promise<LegacyDevice[]> => {
  const rows = await db
    .from('student_sessions')
    .where('user_id', userId)
    .groupBy('device', 'app_version')
    .select('device', 'app_version')
    .max('last_heartbeat as last_seen')
    .orderBy('last_seen', 'desc')
    .limit(MAX_DEVICES)
  return rows.map((d: Record<string, unknown>) => ({ device: d.device, appVersion: d.app_version, lastSeen: Number(d.last_seen) ? new Date(Number(d.last_seen)).toISOString() : null }))
}

export const DB_READS: DeviceReads = {
  hasDeviceInfo: () => columnExists('student_sessions', 'device_info'),
  recentRows: (userId, since) =>
    db
      .from('student_sessions')
      .where('user_id', userId)
      .where('started_at', '>=', since)
      .orderBy('last_heartbeat', 'desc')
      .limit(1000)
      .select('device_info', 'device', 'app_version', 'last_heartbeat') as Promise<DeviceSessionRow[]>,
  legacy: legacyLines,
  names: lookupDeviceNames,
}

/**
 * The profile's device lines. device_info is read only where the column exists (production
 * may not have it yet); without it, or without a session in the last 30 days, today's lines.
 */
export async function readLearnerDevices(userId: number, since: number, io: DeviceReads = DB_READS): Promise<(LearnerDevice | LegacyDevice)[]> {
  if (!(await io.hasDeviceInfo())) return io.legacy(userId)
  const rows = await io.recentRows(userId, since)
  if (!rows.length) return io.legacy(userId)
  const models = rows.map((r) => infoOf(r.device_info)?.device_model).filter((m): m is string => !!m)
  const names = models.length ? await io.names(models) : new Map()
  return summariseDevices(rows, names)
}
