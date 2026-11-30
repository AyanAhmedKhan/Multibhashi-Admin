import { useState } from 'react'
import { fmtDay, fmtInt } from '../../../lib/format'
import { Card, Table, Tabs, Td } from '../../../components/ui'
import { ProductGate, useProduct } from './ProductGate'
import type { DeviceRow, Devices } from './types'

type Breakdown = 'os' | 'osVersions' | 'brands' | 'models' | 'browsers' | 'memory' | 'screens'

const BREAKDOWNS: { value: Breakdown; label: string; title: string; note: string }[] = [
  { value: 'os', label: 'OS', title: 'Operating system', note: '' },
  { value: 'osVersions', label: 'OS version', title: 'OS version', note: 'Windows 10 and 11 can be told apart in Chrome and Edge only; Safari never gives the macOS version.' },
  {
    value: 'brands',
    label: 'Brand',
    title: 'Brand',
    note: 'From the model code, named by Google Play’s list of devices. iPhones, iPads and Macs are Apple; codes the list doesn’t know are “Other / unknown”.',
  },
  {
    value: 'models',
    label: 'Top phone models',
    title: 'Top 25 models',
    note: 'Android browsers report the model code (Chrome, Samsung Internet, Edge, Opera). Apple hides the iPhone and iPad model, so they show with their screen size.',
  },
  { value: 'browsers', label: 'Browser', title: 'Browser and major version', note: '' },
  { value: 'memory', label: 'Memory', title: 'Memory (RAM)', note: 'As the browser reports it: Chrome-based browsers only, capped at 8 GB, so most 6 GB phones say 4 GB. Safari and Firefox don’t report it.' },
  { value: 'screens', label: 'Screens', title: 'Top 10 screen sizes', note: 'In CSS pixels, short side first.' },
]

const share = (pct: number) => `${pct.toFixed(1)}%`

function Rows({ rows }: { rows: DeviceRow[] }) {
  if (!rows.length) return <p className="px-5 py-4 text-sm text-muted-foreground">Nobody in this period.</p>
  return (
    <Table head={['', 'People', 'Share', 'Sessions']}>
      {rows.map((r) => (
        <tr key={r.label} className="border-b">
          <Td className={r.label === 'Not reported' || r.label === 'Other' || r.label === 'Not known' ? 'text-muted-foreground' : 'font-medium'}>{r.label}</Td>
          <Td className="tabular">{fmtInt(r.people)}</Td>
          <Td className="tabular">
            <div className="flex items-center gap-2">
              <span className="w-12 shrink-0">{share(r.pct)}</span>
              <div className="hidden h-2 w-24 rounded-full bg-muted sm:block" aria-hidden>
                <div className="h-2 rounded-full bg-chart" style={{ width: `${Math.min(100, r.pct)}%` }} />
              </div>
            </div>
          </Td>
          <Td className="tabular">{fmtInt(r.sessions)}</Td>
        </tr>
      ))}
    </Table>
  )
}

/**
 * Which devices learners use (design/device-insights §7.6): people by device type, OS and
 * version, brand, model, browser, memory and screen. Each person counts once, under the device
 * they used most, so every list adds up to everyone in the period.
 */
export function DevicesTab({ days }: { days: number }) {
  const q = useProduct<Devices>('devices', { days })
  const [breakdown, setBreakdown] = useState<Breakdown>('os')
  const current = BREAKDOWNS.find((b) => b.value === breakdown)!
  return (
    <ProductGate query={q}>
      {(d) => {
        const coverage = d.totalPeople ? Math.round((d.reportedPeople / d.totalPeople) * 1000) / 10 : 0
        return (
          <>
            <p className="text-sm text-ink-2">
              {d.reportedPeople > 0
                ? `Device details reported for ${fmtInt(d.reportedPeople)} people (${share(coverage)})${d.firstReportedDate ? ` since ${fmtDay(d.firstReportedDate)}` : ''}. People seen only before the app update show as “Not reported”.`
                : 'Device details start with the next app update. Until then, only the device type and OS are known.'}
            </p>

            <Card
              title="Device type"
              padded={false}
              description={`${fmtInt(d.totalPeople)} people with a session in the period, visitors included, each once under the device they used most. PCs and laptops can’t be told apart.`}
            >
              <Rows rows={d.deviceTypes} />
            </Card>

            <Card title={current.title} padded={false} description={current.note || undefined}>
              <div className="px-5 pt-4">
                <Tabs value={breakdown} onChange={setBreakdown} items={BREAKDOWNS.map((b) => ({ value: b.value, label: b.label }))} />
              </div>
              <Rows rows={d[breakdown]} />
            </Card>
          </>
        )
      }}
    </ProductGate>
  )
}
