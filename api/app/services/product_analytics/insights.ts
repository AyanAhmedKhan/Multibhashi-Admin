import ApiException from '#exceptions/api_exception'
import { histQuantile } from '#services/analytics/quiz_metrics'
import { ACTIVE, DWELL_EDGES, FEATURES, FUNNELS, FUNNEL_BY_KEY } from '#services/product_analytics/catalog'
import { publicStatus, readWarehouseConfig, type WarehouseConfig } from '#services/product_analytics/config'
import { yesterdayIst } from '#services/product_analytics/models'
import * as Q from '#services/product_analytics/insights_sql'
import { DEVICE_TYPE_LABELS, type DeviceType } from '#services/product_analytics/device_type'
import { bigQueryWarehouse, bqMessage, isMissingColumn, isNotFound, num, numOrNull, refsOf, str, type QueryParams, type Refs, type Warehouse } from '#services/product_analytics/warehouse'
import { NOT_REPORTED, UNKNOWN_BRAND, deviceLabel, lookupDeviceNames, type DeviceNames } from '#services/device_names'

/**
 * Insights → product analytics (MUL-152): Overview, Devices, Screens, Features, Funnels (with drop-off
 * lists), Retention and Health, read from the modelled BigQuery tables and cached for ten
 * minutes (the models change once a night). Without the GCP_ANALYTICS_* settings every page
 * answers { connected: false, missing } and the console says "not connected yet"; before the
 * tables exist, { ready: false }. Aggregates only, except the drop-off learner list, which the
 * controller requests only for staff who may see learners.
 */

const CACHE_MS = 10 * 60_000
/** A source older than this (hours) is flagged stale on the Health tab and in the digest. */
export const STALE_HOURS = 26

export type NotConnected = { connected: false; missing: string[]; problem: string | null; location: string }
export type NotReady = { connected: true; ready: false; message: string }
export type Ready<T> = { connected: true; ready: true; range: Q.DayRange } & T
export type Answer<T> = NotConnected | NotReady | Ready<T>

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null)
export function change(now: number, before: number): number | null {
  if (!before) return now ? null : 0
  return Math.round(((now - before) / before) * 1000) / 10
}
const day = (v: unknown) => (str(v) ?? '').slice(0, 10)

// ------------------------------------------------------------------ devices (design/device-insights)

/** One line of a Devices breakdown: people (each once), their share of everyone, their sessions. */
export interface DeviceRow {
  label: string
  people: number
  pct: number
  sessions: number
}

export interface DevicesData {
  totalPeople: number
  /** People whose primary device reported the details (the app update onwards). */
  reportedPeople: number
  /** The period's first day with details, YYYY-MM-DD. */
  firstReportedDate: string | null
  deviceTypes: DeviceRow[]
  os: DeviceRow[]
  osVersions: DeviceRow[]
  brands: DeviceRow[]
  models: DeviceRow[]
  browsers: DeviceRow[]
  memory: DeviceRow[]
  screens: DeviceRow[]
}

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
const osLabel = (os: string | null | undefined) => OS_LABELS[os ?? ''] ?? 'Other'
const typeLabel = (t: string | null | undefined) => DEVICE_TYPE_LABELS[(t ?? 'unknown') as DeviceType] ?? DEVICE_TYPE_LABELS.unknown
export const MEMORY_BUCKETS = ['2 GB or less', '4 GB', '8 GB or more']
const OTHER = 'Other'
/** Rows kept out of the top N and listed last, in this order. */
const LAST = [OTHER, UNKNOWN_BRAND, DEVICE_TYPE_LABELS.unknown, NOT_REPORTED]
const TOP = { models: 25, screens: 10, other: 12 }

/** Memory as browsers report it (0.25 … 8, capped): ≤ 2, 4, and 8 or more. */
export function memoryBucket(value: string | null) {
  const gb = value === null ? Number.NaN : Number(value)
  if (!Number.isFinite(gb)) return NOT_REPORTED
  return gb <= 2 ? MEMORY_BUCKETS[0] : gb <= 4 ? MEMORY_BUCKETS[1] : MEMORY_BUCKETS[2]
}

/** A model value of devicesSql: the code (named from Google Play's list), or the shape of a device without one. */
export function modelLabel(value: string | null, names: DeviceNames) {
  if (value === null) return NOT_REPORTED
  if (!value.startsWith('~')) return deviceLabel(value, names)
  const [os, type, screen] = value.slice(1).split('|')
  if (os === 'ios') {
    const kind = type === 'tablet' ? 'iPad' : type === 'phone' ? 'iPhone' : 'iPhone or iPad'
    return screen && /^\d+x\d+$/.test(screen) ? `${kind} (${screen.replace('x', '×')})` : kind
  }
  if (type === 'computer') return `${osLabel(os)} computer`
  const kind = type === 'phone' || type === 'tablet' ? type : 'device'
  return `${osLabel(os)} ${kind} (model not reported)`
}

/** The brand of a model value: the names table's for a code, Apple for iPhones, iPads and Macs. */
function modelBrand(value: string | null, names: DeviceNames) {
  if (value === null) return NOT_REPORTED
  if (value.startsWith('~ios|') || value.startsWith('~macos|')) return 'Apple'
  if (value.startsWith('~')) return UNKNOWN_BRAND
  return names.get(value.toLowerCase())?.brand || UNKNOWN_BRAND
}

/**
 * Rows with the same label summed; the top N by people (ties by label), the rest folded into
 * "Other"; "Other", "Other / unknown", "Not known" and "Not reported" last. pct is of everyone.
 */
export function foldRows(rows: { label: string; people: number; sessions: number }[], total: number, top: number | null, order?: string[]): DeviceRow[] {
  const merged = new Map<string, { people: number; sessions: number }>()
  for (const r of rows) {
    const m = merged.get(r.label) ?? { people: 0, sessions: 0 }
    m.people += r.people
    m.sessions += r.sessions
    merged.set(r.label, m)
  }
  const byPeople = (a: [string, { people: number }], b: [string, { people: number }]) => b[1].people - a[1].people || a[0].localeCompare(b[0])
  const regular = [...merged].filter(([label]) => !LAST.includes(label))
  if (order) regular.sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
  else regular.sort(byPeople)
  const kept = top === null ? regular : regular.slice(0, top)
  for (const [, v] of top === null ? [] : regular.slice(top)) {
    const other = merged.get(OTHER) ?? { people: 0, sessions: 0 }
    merged.set(OTHER, { people: other.people + v.people, sessions: other.sessions + v.sessions })
  }
  const last = LAST.filter((label) => merged.has(label)).map((label) => [label, merged.get(label)!] as const)
  return [...kept, ...last]
    .filter(([, v]) => v.people > 0)
    .map(([label, v]) => ({ label, people: v.people, pct: total ? Math.round((v.people / total) * 1000) / 10 : 0, sessions: v.sessions }))
}

export interface Deps {
  config?: WarehouseConfig
  warehouse?: Warehouse
  /** "Yesterday" for tests. */
  today?: () => string
  /** Phone model names (console_device_names); a fake in tests. */
  deviceNames?: (models: (string | null | undefined)[]) => Promise<DeviceNames>
}

export class ProductInsights {
  #cache = new Map<string, { at: number; value: unknown }>()
  #deps: Deps

  constructor(deps: Deps = {}) {
    this.#deps = deps
  }

  clearCache() {
    this.#cache.clear()
  }

  /** The last modelled day: yesterday in IST. */
  lastDay() {
    return this.#deps.today?.() ?? yesterdayIst()
  }

  range(days: number, to = this.lastDay()) {
    return Q.dayRange(days, to)
  }

  private async open(): Promise<{ config: WarehouseConfig; refs: Refs | null; client: Warehouse | null }> {
    const config = this.#deps.config ?? (await readWarehouseConfig())
    if (!config.connected) return { config, refs: null, client: null }
    return { config, refs: refsOf(config), client: this.#deps.warehouse ?? (await bigQueryWarehouse(config)) }
  }

  /**
   * Runs a page's queries with the range parameters; caches the result. Missing settings and
   * missing tables are states the page shows, not errors.
   */
  private async answer<T>(key: string, range: Q.DayRange | null, build: (run: (sql: string, extra?: QueryParams) => Promise<Record<string, unknown>[]>, r: Refs) => Promise<T>): Promise<Answer<T>> {
    const { config, refs, client } = await this.open()
    if (!client || !refs) return { ...publicStatus(config), connected: false } as NotConnected
    const cacheKey = `${key}:${range ? `${range.from}:${range.to}` : ''}`
    const hit = this.#cache.get(cacheKey)
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value as Answer<T>
    const params = range ? Q.rangeParams(range) : {}
    try {
      const value = await build((sql, extra) => client.query(sql, { ...params, ...extra }), refs)
      const result = { connected: true as const, ready: true as const, range: range!, ...value } as Ready<T>
      this.#cache.set(cacheKey, { at: Date.now(), value: result })
      if (this.#cache.size > 300) this.#cache.delete(this.#cache.keys().next().value!)
      return result
    } catch (error) {
      if (isNotFound(error)) {
        return { connected: true, ready: false, message: 'The product analytics tables are not there yet: run analytics:bq-setup --apply, then analytics:export-facts and analytics:models.' }
      }
      if (isMissingColumn(error)) {
        return { connected: true, ready: false, message: 'The tables lack columns this page reads: run analytics:bq-setup --apply, then analytics:models for the days to fill.' }
      }
      throw new ApiException(502, `BigQuery: ${bqMessage(error)}`, 'BIGQUERY_FAILED')
    }
  }

  /** Connection and freshness: when events last arrived, facts were exported, models were built. */
  status() {
    return this.answer('status', null, async (run, r) => {
      const now = Date.now()
      const rows = await run(Q.freshnessSql(r))
      return {
        sources: rows.map((row) => {
          const at = str(row.last_at)
          const hours = at ? Math.round(((now - Date.parse(at)) / 3_600_000) * 10) / 10 : null
          return { source: String(row.source), at, hours, stale: hours === null || hours > STALE_HOURS }
        }),
      }
    })
  }

  overview(range: Q.DayRange) {
    return this.answer('overview', range, async (run, r) => {
      const [daily, totals, signups, activation, weekly, weeklySignups, deviceTypes] = await Promise.all([
        run(Q.activeDailySql(r)),
        run(Q.activeTotalsSql(r)),
        run(Q.signupsDailySql(r)),
        run(Q.activationSql(r)),
        run(Q.weeklyTrendSql(r)),
        run(Q.weeklySignupsSql(r)),
        // m_sessions.device_type arrived with design/device-insights: a dataset without it yet
        // shows no device list rather than failing the Overview.
        run(Q.deviceTypesSql(r)).catch((error) => (isMissingColumn(error) ? [] : Promise.reject(error))),
      ])
      const t = totals[0] ?? {}
      const dayNo = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / 86_400_000)
      const series = Array.from({ length: range.days }, (_, i) => {
        const label = new Date((dayNo(range.from) + i) * 86_400_000).toISOString().slice(0, 10)
        const row = daily.find((d) => day(d.day) === label)
        const s = signups.find((x) => day(x.day) === label)
        return {
          day: label,
          activeLearners: num(row?.dau),
          visitors: num(row?.visitors),
          sessions: num(row?.sessions),
          minutes: Math.round(num(row?.seconds) / 60),
          signups: num(s?.signups),
        }
      })
      const newVerified = series.reduce((sum, d) => sum + d.signups, 0)
      const prevVerified = signups.filter((x) => day(x.day) <= range.prevTo).reduce((sum, x) => sum + num(x.signups), 0)
      const mau = num(t.mau)
      const last7 = series.slice(-7)
      const a = activation[0] ?? {}
      return {
        totals: {
          dau: num(t.dau),
          wau: num(t.wau),
          mau,
          // Average daily actives over the last 7 days ÷ monthly actives (same as Users & growth).
          stickiness: mau && last7.length ? Math.round((last7.reduce((s, d) => s + d.activeLearners, 0) / last7.length / mau) * 1000) / 10 : 0,
          periodActive: num(t.period_active),
          prevActive: num(t.prev_active),
          periodActiveChange: change(num(t.period_active), num(t.prev_active)),
          sessions: num(t.sessions),
          prevSessions: num(t.prev_sessions),
          sessionsChange: change(num(t.sessions), num(t.prev_sessions)),
          avgSessionMinutes: num(t.sessions) ? Math.round((num(t.seconds) / 60 / num(t.sessions)) * 10) / 10 : 0,
          newVerified,
          prevVerified,
          newVerifiedChange: change(newVerified, prevVerified),
          activation: { cohort: num(a.cohort), activated: num(a.activated), rate: pct(num(a.activated), num(a.cohort)), bySignup: num(a.by_signup) },
        },
        series,
        weekly: weekly.map((w) => ({
          week: day(w.week),
          activeLearners: num(w.active),
          sessions: num(w.sessions),
          signups: num(weeklySignups.find((s) => day(s.week) === day(w.week))?.signups),
        })),
        deviceTypes: deviceTypes.map((d) => {
          const deviceType = str(d.device_type) ?? 'unknown'
          return { deviceType, label: typeLabel(deviceType), people: num(d.people), sessions: num(d.sessions) }
        }),
      }
    })
  }

  /**
   * The Devices tab (design/device-insights §7.6): people by device type, OS, OS version, brand,
   * model, browser, memory and screen, each person once under their primary device, so every
   * breakdown adds up to everyone in the period. Model codes are named from Google Play's list.
   */
  devices(range: Q.DayRange) {
    return this.answer<DevicesData>('devices', range, async (run, r) => {
      const rows = (await run(Q.devicesSql(r))).map((x) => ({ dimension: String(x.dimension), value: str(x.value), people: num(x.people), sessions: num(x.sessions) }))
      const of = (dimension: string) => rows.filter((x) => x.dimension === dimension)
      const totalPeople = of('device_type').reduce((sum, x) => sum + x.people, 0)
      const models = of('model')
      const codes = models.map((m) => m.value).filter((v): v is string => v !== null && !v.startsWith('~'))
      const names = codes.length ? await (this.#deps.deviceNames ?? lookupDeviceNames)(codes) : new Map()
      const fold = (list: { label: string; people: number; sessions: number }[], top: number | null, order?: string[]) => foldRows(list, totalPeople, top, order)
      const labelled = (dimension: string, label: (value: string | null) => string) => of(dimension).map((x) => ({ label: label(x.value), people: x.people, sessions: x.sessions }))
      const version = (value: string | null) => {
        if (value === null) return NOT_REPORTED
        const [os, major] = value.split(' ')
        return major && major !== '?' ? `${osLabel(os)} ${major}` : `${osLabel(os)} (version not known)`
      }
      const browser = (value: string | null) => {
        if (value === null) return NOT_REPORTED
        const [name, major] = value.split(' ')
        return [BROWSER_LABELS[name] ?? BROWSER_LABELS.other, major].filter(Boolean).join(' ')
      }
      return {
        totalPeople,
        reportedPeople: of('reported').find((x) => x.value === 'yes')?.people ?? 0,
        firstReportedDate: of('first_reported')[0]?.value?.slice(0, 10) ?? null,
        deviceTypes: fold(labelled('device_type', typeLabel), null),
        os: fold(labelled('os', osLabel), TOP.other),
        osVersions: fold(labelled('os_version', version), TOP.other),
        brands: fold(models.map((m) => ({ label: modelBrand(m.value, names), people: m.people, sessions: m.sessions })), TOP.other),
        models: fold(models.map((m) => ({ label: modelLabel(m.value, names), people: m.people, sessions: m.sessions })), TOP.models),
        browsers: fold(labelled('browser', browser), TOP.other),
        memory: fold(labelled('memory', memoryBucket), null, MEMORY_BUCKETS),
        screens: fold(labelled('screen', (v) => (v === null ? NOT_REPORTED : v.replace('x', '×'))), TOP.screens),
      }
    })
  }

  screens(range: Q.DayRange) {
    return this.answer('screens', range, async (run, r) => {
      const [rows, users, dwell, paths] = await Promise.all([run(Q.screensSql(r)), run(Q.screenUsersSql(r)), run(Q.dwellSql(r)), run(Q.pathsSql(r))])
      const hist = new Map<string, number[]>()
      for (const d of dwell) {
        const screen = String(d.screen)
        if (!hist.has(screen)) hist.set(screen, new Array(DWELL_EDGES.length - 1).fill(0))
        const b = num(d.bucket)
        if (b >= 0 && b < DWELL_EDGES.length - 1) hist.get(screen)![b] += num(d.n)
      }
      const top = (screen: string, direction: 'in' | 'out') =>
        paths
          .filter((p) => p.screen === screen && p.direction === direction)
          .map((p) => ({ screen: String(p.other), views: num(p.n) }))
          .sort((a, b) => b.views - a.views)
          .slice(0, 5)
      const screens = rows
        .filter((s) => num(s.views) > 0)
        .map((s) => {
          const screen = String(s.screen)
          const views = num(s.views)
          const median = histQuantile(hist.get(screen) ?? [], DWELL_EDGES, 50)
          return {
            screen,
            views,
            prevViews: num(s.prev_views),
            viewsChange: change(views, num(s.prev_views)),
            users: num(users.find((u) => u.screen === screen)?.users),
            medianSeconds: median === null ? null : Math.round(median),
            exits: num(s.exits),
            exitRate: pct(num(s.exits), views),
            into: top(screen, 'in'),
            outOf: top(screen, 'out'),
          }
        })
      return { screens }
    })
  }

  features(range: Q.DayRange) {
    return this.answer('features', range, async (run, r) => {
      const [rows, daily, matrix] = await Promise.all([run(Q.featuresSql(r)), run(Q.featureDailySeriesSql(r)), run(Q.featureRetentionSql(r))])
      const active = rows.find((f) => f.feature === ACTIVE)
      const wau = num(active?.users_7d)
      const features = FEATURES.map((def) => {
        const row = rows.find((f) => f.feature === def.key)
        const users = num(row?.users)
        return {
          key: def.key,
          label: def.label,
          users,
          prevUsers: num(row?.prev_users),
          usersChange: change(users, num(row?.prev_users)),
          users7d: num(row?.users_7d),
          adoption: pct(num(row?.users_7d), wau),
          uses: num(row?.uses),
          usesPerUser: users ? Math.round((num(row?.uses) / users) * 10) / 10 : 0,
          series: daily.filter((d) => d.feature === def.key).map((d) => ({ day: day(d.day), users: num(d.users) })),
        }
      })
      const retention = [...new Set(matrix.map((m) => String(m.first_feature)))].map((feature) => {
        const cell = (offset: number) => {
          const m = matrix.find((x) => x.first_feature === feature && num(x.week_offset) === offset)
          return m ? { cohort: num(m.cohort), rate: pct(num(m.active), num(m.cohort)) } : null
        }
        return { feature, label: FEATURES.find((f) => f.key === feature)?.label ?? feature, week1: cell(1), week2: cell(2), week4: cell(4) }
      })
      return { wau, features, retention }
    })
  }

  funnels(range: Q.DayRange, breakdown: Q.Breakdown | null = null, funnelKey: string | null = null) {
    const maxSteps = Math.max(...FUNNELS.map((f) => f.steps.length))
    return this.answer(`funnels:${breakdown ?? ''}:${funnelKey ?? ''}`, range, async (run, r) => {
      const [current, previous, segmented] = await Promise.all([
        run(Q.funnelStepsSql(r, null, maxSteps)),
        run(Q.funnelStepsPrevSql(r, maxSteps)),
        breakdown ? run(Q.funnelStepsSql(r, breakdown, maxSteps)) : Promise.resolve([]),
      ])
      const stepsOf = (rows: Record<string, unknown>[], funnel: string, segment = 'all') => {
        const def = FUNNEL_BY_KEY.get(funnel)!
        return def.steps.map((s, k) => {
          const row = rows.find((x) => x.funnel === funnel && x.segment === segment && num(x.step) === k)
          return { label: s.label, users: num(row?.users), medianGapSeconds: numOrNull(row?.median_gap_s) }
        })
      }
      const funnels = FUNNELS.map((f) => {
        const steps = stepsOf(current, f.key)
        const prev = stepsOf(previous, f.key)
        const first = steps[0]?.users ?? 0
        const lastUsers = steps[steps.length - 1]?.users ?? 0
        const prevConversion = pct(prev[prev.length - 1]?.users ?? 0, prev[0]?.users ?? 0)
        return {
          key: f.key,
          label: f.label,
          windowDays: f.windowDays,
          steps: steps.map((s, k) => ({
            ...s,
            fromPrevious: k === 0 ? null : pct(s.users, steps[k - 1].users),
            fromFirst: pct(s.users, first),
            dropped: k === 0 ? 0 : steps[k - 1].users - s.users,
          })),
          conversion: pct(lastUsers, first),
          conversionBefore: prevConversion,
          startedBefore: prev[0]?.users ?? 0,
          /** People per step in the period before. */
          previous: prev.map((s) => s.users),
        }
      })
      const segments =
        breakdown && funnelKey && FUNNEL_BY_KEY.has(funnelKey)
          ? [...new Set(segmented.filter((x) => x.funnel === funnelKey).map((x) => String(x.segment)))]
              .map((segment) => {
                const steps = stepsOf(segmented, funnelKey, segment)
                return { segment, steps: steps.map((s) => s.users), conversion: pct(steps[steps.length - 1].users, steps[0].users) }
              })
              .sort((a, b) => b.steps[0] - a.steps[0])
              .slice(0, 12)
          : []
      return { funnels, breakdown, segments }
    })
  }

  /**
   * Who stopped after a step (1-based `step`: reached it, never the next). Segments always;
   * the learner list only with includeLearners (teachers-dashboard ids, never contact details).
   */
  dropoffs(range: Q.DayRange, funnelKey: string, step: number, includeLearners: boolean) {
    const def = FUNNEL_BY_KEY.get(funnelKey)
    if (!def) throw new ApiException(422, 'Unknown funnel', 'VALIDATION_FAILED')
    if (step < 1 || step >= def.steps.length) throw new ApiException(422, `Pick a step between 1 and ${def.steps.length - 1}`, 'VALIDATION_FAILED')
    return this.answer(`dropoffs:${funnelKey}:${step}:${includeLearners}`, range, async (run, r) => {
      const extra = { funnel: funnelKey, reached: step }
      const [segments, learners] = await Promise.all([
        run(Q.dropoffSegmentsSql(r), extra),
        includeLearners ? run(Q.dropoffLearnersSql(r), extra) : Promise.resolve(null),
      ])
      const by = (dimension: string) =>
        segments
          .filter((s) => s.dimension === dimension)
          .map((s) => ({ value: String(s.value), people: num(s.people) }))
          .sort((a, b) => b.people - a.people)
          .slice(0, 8)
      return {
        funnel: funnelKey,
        step,
        stoppedAfter: def.steps[step - 1].label,
        nextStep: def.steps[step].label,
        total: by('platform').reduce((s, x) => s + x.people, 0),
        byPlatform: by('platform'),
        byVersion: by('app_version'),
        byChannel: by('channel'),
        learners: learners
          ? learners.map((l) => ({
              tdUserId: numOrNull(l.td_user_id),
              signedIn: l.signed_in === true,
              platform: str(l.platform),
              appVersion: str(l.app_version),
              channel: str(l.channel),
              startDate: day(l.start_date),
              lastStepAt: str(l.last_step_at),
            }))
          : null,
      }
    })
  }

  retention(range: Q.DayRange, filter: Q.RetentionFilter) {
    const key = `retention:${filter.basis ?? ''}:${filter.channel ?? ''}:${filter.feature ?? ''}`
    return this.answer(key, range, async (run, r) => {
      const extra: QueryParams = {}
      if (filter.basis) extra.basis = filter.basis
      if (filter.channel) extra.channel = filter.channel
      if (filter.feature) extra.feature = filter.feature
      const [rows, options] = await Promise.all([run(Q.retentionSql(r, filter), extra), run(Q.retentionOptionsSql(r))])
      const weeks = [...new Set(rows.map((x) => day(x.cohort_week)))].sort()
      const cohorts = weeks.map((week) => {
        const of = rows.filter((x) => day(x.cohort_week) === week)
        const size = num(of.find((x) => num(x.week_offset) === 0)?.cohort ?? of[0]?.cohort)
        const maxOffset = Math.max(...of.map((x) => num(x.week_offset)))
        return {
          week,
          users: size,
          weeks: Array.from({ length: 12 }, (_, k) => (k > maxOffset ? null : pct(num(of.find((x) => num(x.week_offset) === k)?.active), size) ?? 0)),
        }
      })
      const choices = (dimension: string) =>
        options
          .filter((o) => o.dimension === dimension)
          .map((o) => ({ value: String(o.value), people: num(o.people) }))
          .sort((a, b) => b.people - a.people)
      return { filter, cohorts, channels: choices('channel').slice(0, 30), features: choices('first_feature'), bases: choices('basis') }
    })
  }

  health(range: Q.DayRange) {
    return this.answer('health', range, async (run, r) => {
      const q = Q.healthSql(r)
      // m_health_daily's device columns arrived with design/device-insights: without them the splits are empty.
      const byDevice = (sql: string) => run(sql).catch((error) => (isMissingColumn(error) ? [] : Promise.reject(error)))
      const [errorsDaily, errorsByType, errorsByScreen, errorsByVersion, slowApis, vitals, slowScreens, freshness, errorsByDevice, failuresByDevice] = await Promise.all([
        run(q.errorsDaily),
        run(q.errorsByType),
        run(q.errorsByScreen),
        run(q.errorsByVersion),
        run(q.slowApis),
        run(q.vitals),
        run(q.slowScreens),
        run(Q.freshnessSql(r)),
        byDevice(q.errorsByDevice),
        byDevice(q.failuresByDevice),
      ])
      const device = (rows: Record<string, unknown>[]) =>
        rows.map((x) => {
          const os = str(x.os)
          const osVersion = str(x.os_version)
          return {
            deviceType: str(x.device_type) ?? 'unknown',
            os,
            osVersion,
            label: osVersion ? `${osLabel(os)} ${osVersion}` : `${osLabel(os)} (version not known)`,
            events: num(x.events),
            users: num(x.users),
          }
        })
      const now = Date.now()
      const round = (v: unknown, digits = 0) => {
        const n = numOrNull(v)
        return n === null ? null : Math.round(n * 10 ** digits) / 10 ** digits
      }
      return {
        errorsDaily: errorsDaily.map((e) => ({ day: day(e.day), events: num(e.events) })),
        errorsByType: errorsByType.map((e) => ({ type: String(e.name), events: num(e.events), screens: num(e.screens) })),
        errorsByScreen: errorsByScreen.map((e) => ({ screen: String(e.screen), events: num(e.events) })),
        errorsByVersion: errorsByVersion.map((e) => ({ appVersion: String(e.app_version), platform: String(e.platform), events: num(e.events) })),
        slowApis: slowApis.map((a) => ({ endpoint: String(a.endpoint), events: num(a.events), p50: round(a.p50), p95: round(a.p95) })),
        vitals: vitals.map((v) => ({ name: String(v.name), events: num(v.events), p75: round(v.p75, v.name === 'CLS' ? 3 : 0), poorShare: round(num(v.poor_share) * 100, 1) })),
        slowScreens: slowScreens.map((s) => ({ screen: String(s.screen), appVersion: String(s.app_version), events: num(s.events), p75: round(s.p75), poorShare: round(num(s.poor_share) * 100, 1) })),
        errorsByDevice: device(errorsByDevice),
        failuresByDevice: device(failuresByDevice),
        freshness: freshness.map((row) => {
          const at = str(row.last_at)
          const hours = at ? Math.round(((now - Date.parse(at)) / 3_600_000) * 10) / 10 : null
          return { source: String(row.source), at, hours, stale: hours === null || hours > STALE_HOURS }
        }),
      }
    })
  }
}

export default new ProductInsights()
