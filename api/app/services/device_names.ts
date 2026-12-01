import db from '@adonisjs/lucid/services/db'
import { tableExists } from '#helpers/schema'
import { DEVICE_MODEL_RE } from '#helpers/device_details'

/**
 * Phone model names (design/device-insights §7.5). Browsers report an Android phone's model code
 * ("SM-A125F"); Google Play's public list of supported devices names it ("Samsung", "Galaxy
 * A12"). `devices:sync-names` loads that list into console_device_names; the Devices tab and the
 * learner profile look codes up here. A code the table doesn't know, or no table at all, shows as
 * the raw code with brand "Other / unknown": a page never fails for want of a name.
 */

export const SUPPORTED_DEVICES_URL = 'https://storage.googleapis.com/play_public/supported_devices.csv'
export const TABLE = 'console_device_names'
export const UNKNOWN_BRAND = 'Other / unknown'
export const NOT_REPORTED = 'Not reported'

export interface DeviceName {
  model: string
  brand: string
  name: string
}

/** Names keyed by the lower-cased model code. */
export type DeviceNames = Map<string, { brand: string; name: string }>

const HEADER = ['retail branding', 'marketing name', 'device', 'model']
const tidy = (s: string) => s.replace(/\s+/g, ' ').trim()

/** The file's text: UTF-16LE (how Google publishes it, with a byte-order mark) or UTF-8. */
function decode(buf: Buffer) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le')
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // UTF-16BE: swap to LE.
    const le = Buffer.from(buf.subarray(2))
    le.swap16()
    return le.toString('utf16le')
  }
  // UTF-16LE without a BOM: every other byte of ASCII text is zero.
  if (buf.length >= 4 && buf[1] === 0 && buf[3] === 0 && buf[0] !== 0) return buf.toString('utf16le')
  return buf.toString('utf8').replace(/^﻿/, '')
}

/** RFC 4180 rows: quoted fields may hold commas, line breaks and doubled quotes. */
function csvRows(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else field += c
  }
  if (field || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/**
 * Google Play's supported_devices.csv (Retail Branding, Marketing Name, Device, Model) as
 * { model, brand, name }. Skipped: rows without a model, models the app's sanitiser would never
 * send (so they can't match, and some are longer than the key column), and rows with neither
 * brand nor name. A model listed again (also in another case: MySQL compares without case) keeps
 * its first row. A brand spelled two ways ("Vivo", "vivo") takes the spelling with more rows.
 */
export function parseSupportedDevicesCsv(buf: Buffer): DeviceName[] {
  const [header, ...rows] = csvRows(decode(buf))
  const columns = (header ?? []).map((h) => tidy(h).toLowerCase())
  const at = HEADER.map((h) => columns.indexOf(h))
  if (at.some((i) => i < 0)) throw new Error('Not the supported devices list: expected the columns Retail Branding, Marketing Name, Device, Model')
  const [brandAt, nameAt, , modelAt] = at

  const spellings = new Map<string, Map<string, number>>()
  for (const r of rows) {
    const brand = tidy(r[brandAt] ?? '')
    if (!brand) continue
    const key = brand.toLowerCase()
    if (!spellings.has(key)) spellings.set(key, new Map())
    const counts = spellings.get(key)!
    counts.set(brand, (counts.get(brand) ?? 0) + 1)
  }
  const canonical = new Map([...spellings].map(([key, counts]) => [key, [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0]]))

  const out: DeviceName[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    const model = (r[modelAt] ?? '').trim()
    if (!model || !DEVICE_MODEL_RE.test(model)) continue
    const key = model.toLowerCase()
    if (seen.has(key)) continue
    const rawBrand = tidy(r[brandAt] ?? '')
    const brand = canonical.get(rawBrand.toLowerCase()) ?? rawBrand
    const name = tidy(r[nameAt] ?? '')
    if (!brand && !name) continue
    seen.add(key)
    out.push({ model, brand: brand.slice(0, 100), name: name.slice(0, 255) })
  }
  return out
}

/**
 * "Samsung Galaxy A12 (SM-A125F)": brand and name, then the code. The brand isn't repeated when
 * the name starts with it ("realme 8 (RMX3085)"), and the code isn't when it is the name
 * ("Oppo CPH2269"). An unknown code is shown as it is; no code is "Not reported".
 */
export function deviceLabel(model: string | null | undefined, names: DeviceNames): string {
  const code = typeof model === 'string' ? model.trim() : ''
  if (!code) return NOT_REPORTED
  const hit = names.get(code.toLowerCase())
  if (!hit) return code
  const name = hit.name && hit.name.toLowerCase() !== code.toLowerCase() ? hit.name : ''
  const brand = hit.brand && !(name && name.toLowerCase().startsWith(hit.brand.toLowerCase())) ? hit.brand : ''
  const words = [brand, name].filter(Boolean).join(' ')
  if (!name) return words ? `${words} ${code}` : code
  return `${words} (${code})`
}

/** "Samsung Galaxy A12": brand and name without the code (the learner profile); the code when unknown; null without one. */
export function deviceName(model: string | null | undefined, names: DeviceNames): string | null {
  const code = typeof model === 'string' ? model.trim() : ''
  if (!code) return null
  const label = deviceLabel(code, names)
  return label.endsWith(` (${code})`) ? label.slice(0, -(code.length + 3)) : label
}

/** The brand of a model code, or "Other / unknown". */
export function brandOf(model: string | null | undefined, names: DeviceNames): string {
  const code = typeof model === 'string' ? model.trim().toLowerCase() : ''
  return (code && names.get(code)?.brand) || UNKNOWN_BRAND
}

// ------------------------------------------------------------------ lookups (MySQL)

const CACHE_MS = 10 * 60_000
const cache = new Map<string, { at: number; value: { brand: string; name: string } | null }>()

export function clearDeviceNamesCache() {
  cache.clear()
}

/**
 * Names for these model codes (case-insensitive), keyed by the lower-cased code. Each code's
 * answer, found or not, is cached for ten minutes. Without the table (the console migration not
 * run yet) or on any database error, the codes simply have no name.
 */
export async function lookupDeviceNames(models: (string | null | undefined)[]): Promise<DeviceNames> {
  const out: DeviceNames = new Map()
  const wanted = [...new Set(models.filter((m): m is string => typeof m === 'string').map((m) => m.trim().toLowerCase()))].filter((m) => DEVICE_MODEL_RE.test(m))
  if (!wanted.length) return out
  const now = Date.now()
  const missing = wanted.filter((m) => {
    const hit = cache.get(m)
    return !hit || now - hit.at >= CACHE_MS
  })
  if (missing.length) {
    try {
      if (!(await tableExists(TABLE))) return out
      for (let i = 0; i < missing.length; i += 500) {
        const batch = missing.slice(i, i + 500)
        const rows = (await db.from(TABLE).whereIn('model', batch).select('model', 'brand', 'marketing_name')) as { model: string; brand: string | null; marketing_name: string | null }[]
        const found = new Map(rows.map((r) => [String(r.model).toLowerCase(), { brand: r.brand ?? '', name: r.marketing_name ?? '' }]))
        for (const m of batch) cache.set(m, { at: now, value: found.get(m) ?? null })
      }
      if (cache.size > 20_000) for (const key of [...cache.keys()].slice(0, cache.size - 20_000)) cache.delete(key)
    } catch {
      return out
    }
  }
  for (const m of wanted) {
    const value = cache.get(m)?.value
    if (value) out.set(m, value)
  }
  return out
}

/**
 * Upserts the names into console_device_names in batches of 1000 (devices:sync-names). Models
 * that dropped off Google's list keep their last name. Returns how many rows the table held
 * before and holds after.
 */
export async function saveDeviceNames(rows: DeviceName[], now = new Date()) {
  const count = async () => Number((await db.from(TABLE).count('* as total'))[0]?.total ?? 0)
  const before = await count()
  for (let i = 0; i < rows.length; i += 1000) {
    const batch = rows.slice(i, i + 1000).map((r) => ({ model: r.model, brand: r.brand, marketing_name: r.name, updated_at: now }))
    await db.table(TABLE).multiInsert(batch).knexQuery.onConflict('model').merge(['brand', 'marketing_name', 'updated_at'])
  }
  clearDeviceNamesCache()
  return { before, after: await count() }
}
