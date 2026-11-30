import env from '#start/env'

/**
 * Alerts to ntfy (the topic in QUIZ_ALERT_NTFY_TOPIC), published as JSON to the server root.
 * The title and message travel in the UTF-8 body: as a `Title` header, "₹" made Node's fetch
 * refuse the request before it was sent (header values must be Latin-1), so the spend alert
 * could never be delivered.
 */

export interface NtfyMessage {
  title: string
  message: string
  /** 1 (min) … 3 (default) … 5 (urgent) */
  priority?: 1 | 2 | 3 | 4 | 5
  tags?: string[]
}

export const NTFY_SERVER = 'https://ntfy.sh'

/** The request for one message. Pure: headers are ASCII whatever the text. */
export function ntfyRequest(topic: string, m: NtfyMessage, server = NTFY_SERVER) {
  return {
    url: `${server.replace(/\/+$/, '')}/`,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic,
        title: m.title,
        message: m.message,
        priority: m.priority ?? 3,
        tags: m.tags ?? [],
      }),
    },
  }
}

/** Whether alerts have somewhere to go (QUIZ_ALERT_NTFY_TOPIC is set and not blank). */
export function ntfyConfigured() {
  return !!String(env.get('QUIZ_ALERT_NTFY_TOPIC') ?? '').trim()
}

/** Sends one message. false when no topic is set; throws when ntfy refuses it or times out. */
export async function postNtfy(m: NtfyMessage, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const topic = String(env.get('QUIZ_ALERT_NTFY_TOPIC') ?? '').trim()
  if (!topic) return false
  const { url, init } = ntfyRequest(topic, m)
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`ntfy answered ${res.status}`)
  return true
}
