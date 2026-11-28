/**
 * Asks Accord whether a person is still a member of OpenBridge.
 *
 * OpenBridge runs on a home network, out of reach of the Nubisco bus, so it
 * cannot hear Accord's person events. Instead it asks, at sign-in and every few
 * minutes for each person with a live session (an exception to the fleet's
 * no-polling rule, decided by Jose on 2026-11-28, see the README).
 *
 * It authenticates as the `openbridge` app with its own client credentials
 * (the client_credentials grant at `/api/auth/token`) and reads
 * `GET /api/m2m/members/:userId`. Accord answers that route with 404
 * `not_a_member` for anyone who is not an active member of this app: removed,
 * deactivated and erased look the same, on purpose, and all three end access.
 *
 * Anything else (a network failure, a timeout, Accord down, a credential
 * Accord refuses) is `unknown`, and an unknown answer never ends a session.
 * The bridge runs a house: a network blip must not lock its people out.
 */

export type MemberCheck =
  | { status: 'member'; email?: string; name?: string; picture?: string }
  | { status: 'gone' }
  | { status: 'unknown'; reason: string }

export interface AccordMembersOptions {
  /** Accord's auth host, where its machine routes live. */
  origin: string
  clientId: string
  clientSecret: string
  /** Per request. Defaults to 10 seconds. */
  timeoutMs?: number
  fetch?: typeof fetch
  clock?: () => number
}

export class AccordMembers {
  private readonly origin: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly clock: () => number
  private cached: { token: string; expiresAt: number } | null = null

  constructor(private readonly options: AccordMembersOptions) {
    this.origin = options.origin.replace(/\/$/, '')
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init))
    this.clock = options.clock ?? Date.now
  }

  private async machineToken(): Promise<string> {
    if (this.cached && this.cached.expiresAt > this.clock() + 60_000) return this.cached.token
    const res = await this.fetchImpl(`${this.origin}/api/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: this.options.clientId,
        client_secret: this.options.clientSecret,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    if (!res.ok) throw new Error(`token refused (${res.status})`)
    const body = (await res.json()) as { access_token?: string; expires_in?: number }
    if (!body.access_token) throw new Error('token response without access_token')
    this.cached = { token: body.access_token, expiresAt: this.clock() + (body.expires_in ?? 300) * 1000 }
    return body.access_token
  }

  async check(userId: string): Promise<MemberCheck> {
    try {
      const token = await this.machineToken()
      const res = await this.fetchImpl(`${this.origin}/api/m2m/members/${encodeURIComponent(userId)}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      if (res.status === 200) {
        const body = (await res.json()) as { email?: unknown; name?: unknown; picture?: unknown }
        return {
          status: 'member',
          ...(typeof body.email === 'string' ? { email: body.email } : {}),
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(typeof body.picture === 'string' ? { picture: body.picture } : {}),
        }
      }
      if (res.status === 404) {
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        // Only Accord's own answer ends access. A 404 from something in
        // between (a proxy, a wrong address) is not news about the person.
        if (body.error === 'not_a_member') return { status: 'gone' }
        return { status: 'unknown', reason: 'unexpected 404' }
      }
      // A refused machine token gets a fresh one next time.
      if (res.status === 401) this.cached = null
      return { status: 'unknown', reason: `members answered ${res.status}` }
    } catch (err) {
      return { status: 'unknown', reason: (err as Error).message }
    }
  }
}

/** The client credentials, when this install has them. */
export function accordMemberCredentials(
  env: NodeJS.ProcessEnv = process.env,
): { clientId: string; clientSecret: string } | null {
  const clientId = env.ACCORD_CLIENT_ID?.trim()
  const clientSecret = env.ACCORD_CLIENT_SECRET?.trim()
  return clientId && clientSecret ? { clientId, clientSecret } : null
}

/** How often each live session's person is checked, in milliseconds. Five minutes unless set. */
export function memberCheckIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const sec = Number(env.ACCORD_MEMBER_CHECK_SECONDS)
  return Number.isFinite(sec) && sec >= 30 ? sec * 1000 : 5 * 60 * 1000
}
