/**
 * Optional sign-in with Accord, Nubisco's sign-in service.
 *
 * Enabled when ACCORD_ENABLED=true. Off by default so the OSS image
 * stays fully usable without external auth. When enabled, this module:
 *
 *   - Verifies Accord-issued JWTs with @nubisco/accord-client, Accord's own
 *     client (public on npm, MIT), plus the daemon's own checks below.
 *   - Issues a short-lived, HMAC-signed local session cookie so subsequent
 *     /api/* requests don't have to re-validate against Accord.
 *   - Adds a Fastify onRequest hook that requires a valid session for any
 *     /api/* or /ws/* route, except /api/health (so Docker healthcheck
 *     keeps working). /auth/* (the auth endpoints themselves) stays public.
 *     The check uses the route the router matched and a normalized path,
 *     never the raw URL, see requiresSession().
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { createHmac, randomBytes } from 'crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import os from 'os'
import type { Socket } from 'net'
import { join } from 'path'
import { AccordTokenError, JwksVerifier, type AccordClaims } from '@nubisco/accord-client'
import type { MemberCheck } from './accord-members.js'
import { SessionStore } from './sessions.js'

const COOKIE_NAME = 'openbridge_session'
const SESSION_TTL_SEC = 7 * 24 * 60 * 60 // 7 days

export interface TAuthConfig {
  enabled: boolean
  issuer: string | null
  /**
   * Where the browser talks to Accord: sign-in, sign-out and the account
   * switcher. Not the issuer, which stays an identifier in tokens while
   * browser sessions live on the auth host. Null when the issuer is.
   */
  authOrigin: string | null
  appId: string | null
  secret: Buffer
  /**
   * The sessions that count. A cookie whose session id is not here is refused,
   * which is how a session ends before its cookie expires. Null when sign-in
   * is off.
   */
  sessions: SessionStore | null
}

interface TSessionPayload {
  /** The session's id in the SessionStore. A cookie without one is refused. */
  sid?: string
  userId: string
  email: string
  /** Accord avatar URL, absent when the person has no avatar. */
  picture?: string
  /** Display name from Accord, absent when it sent none. */
  name?: string
  exp: number
}

/**
 * Keep a `picture` claim only when it is an avatar served by our own issuer.
 *
 * The value becomes an `<img src>` on every page, so a token that carried a
 * URL anywhere else would have this app fetch it, announcing the viewer to
 * whoever controls it. Restricting it to the issuer's origin under
 * `/api/avatars/` means the only thing it can point at is the avatar service
 * the token came from. Credentials in the URL are refused outright: they have
 * no business in an image source and are a sign the value was built by
 * something other than Accord.
 *
 * An absent or unusable claim returns undefined, which clears any stored value.
 * Accord omits `picture` entirely for someone with no avatar, so absent
 * means "no avatar" rather than "unchanged".
 */
export function acceptPictureClaim(issuer: string | null, picture: unknown): string | undefined {
  if (!issuer || typeof picture !== 'string' || picture === '') return undefined
  let url: URL
  let base: URL
  try {
    url = new URL(picture)
    base = new URL(issuer)
  } catch {
    return undefined
  }
  if (url.origin !== base.origin) return undefined
  if (!url.pathname.startsWith('/api/avatars/')) return undefined
  if (url.username !== '' || url.password !== '') return undefined
  return url.toString()
}

/**
 * Keep a `name` claim when it is a usable display name.
 *
 * It is shown as text, never as markup, so the only checks are that it is a
 * non-empty string and short enough not to bloat the session cookie. Anything
 * else returns undefined, and the user menu falls back to the email.
 */
export function acceptNameClaim(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined
  const trimmed = name.trim()
  if (trimmed === '' || trimmed.length > 200) return undefined
  return trimmed
}

function getConfigDir(): string {
  // The Docker image mounts /root/.openbridge as a persistent volume.
  // Fall back to the user's home dir for `pnpm dev` runs.
  return existsSync('/root/.openbridge') ? '/root/.openbridge' : `${os.homedir()}/.openbridge`
}

function loadOrCreateSecret(): Buffer {
  const explicit = process.env.OPENBRIDGE_SESSION_SECRET
  if (explicit && explicit.length >= 16) return Buffer.from(explicit, 'utf8')

  const dir = getConfigDir()
  const path = `${dir}/session.key`
  if (existsSync(path)) return readFileSync(path)

  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const secret = randomBytes(32)
  writeFileSync(path, secret, { mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch {
    // best effort: chmod fails on non-POSIX volumes
  }
  return secret
}

/**
 * The browser-facing origin: where sign-in, sign-out and the account switcher
 * go. ACCORD_AUTH_ORIGIN when it is set, otherwise the issuer itself. Set it
 * like the issuer, in the install's environment (for Nubisco's own bridge,
 * https://auth.nubisco.io).
 */
export function resolveAuthOrigin(issuer: string | null, configured: string | undefined): string | null {
  const explicit = configured?.trim().replace(/\/$/, '')
  if (explicit) return explicit
  return issuer
}

/**
 * The legacy names, from before Accord replaced Platform (2026-10-28). Read as
 * a fallback for one release so an install that still sets them keeps
 * working. Remove the fallback in the release after the one that adds it.
 */
const LEGACY_ENV: Record<string, string> = {
  ACCORD_ENABLED: 'PLATFORM_ENABLED',
  ACCORD_ISSUER: 'PLATFORM_ISSUER',
  ACCORD_AUTH_ORIGIN: 'PLATFORM_AUTH_ORIGIN',
  ACCORD_APP_ID: 'PLATFORM_APP_ID',
}

/**
 * An ACCORD_* setting, or its legacy PLATFORM_* name when only that is set.
 * The new name wins whenever it is present, even when it is empty.
 */
export function accordEnv(
  name: keyof typeof LEGACY_ENV & string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (env[name] !== undefined) return env[name]
  const legacy = LEGACY_ENV[name]
  return legacy ? env[legacy] : undefined
}

/** The legacy PLATFORM_* names this environment still sets, for a warning at startup. */
export function legacyAccordEnvInUse(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.values(LEGACY_ENV).filter((legacy) => env[legacy] !== undefined)
}

export function loadAuthConfig(): TAuthConfig {
  const flag = accordEnv('ACCORD_ENABLED')?.toLowerCase().trim()
  const enabled = flag === 'true' || flag === '1' || flag === 'yes'
  const issuer = accordEnv('ACCORD_ISSUER')?.replace(/\/$/, '') ?? null
  return {
    enabled,
    issuer,
    authOrigin: resolveAuthOrigin(issuer, accordEnv('ACCORD_AUTH_ORIGIN')),
    // The UI asks Accord for tokens as `openbridge` unless told otherwise, so
    // the daemon expects the same. Never null: the app check below must not
    // have an "off" setting.
    appId: accordEnv('ACCORD_APP_ID')?.trim() || 'openbridge',
    secret: loadOrCreateSecret(),
    sessions: enabled ? new SessionStore(join(getConfigDir(), 'sessions.json')) : null,
  }
}

function signSession(secret: Buffer, payload: TSessionPayload): string {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secret).update(data).digest('base64url')
  return `${data}.${sig}`
}

function verifySession(secret: Buffer, cookie: string): TSessionPayload | null {
  const dot = cookie.indexOf('.')
  if (dot < 0) return null
  const data = cookie.slice(0, dot)
  const sig = cookie.slice(dot + 1)
  const expected = createHmac('sha256', secret).update(data).digest('base64url')
  if (sig !== expected) return null
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as TSessionPayload
    if (payload.exp < Math.floor(Date.now() / 1000)) return null
    return payload
  } catch {
    return null
  }
}

/**
 * The live session behind a cookie: a valid signature, not expired, and still
 * recorded. What Accord last said about the person (email, name, picture)
 * comes from the record, so a change there shows without a new sign-in.
 */
function liveSession(config: TAuthConfig, cookie: string | null): TSessionPayload | null {
  if (!cookie || !config.sessions) return null
  const payload = verifySession(config.secret, cookie)
  if (!payload?.sid) return null
  const record = config.sessions.get(payload.sid)
  if (!record || record.userId !== payload.userId) return null
  return {
    sid: record.id,
    userId: record.userId,
    email: record.email,
    ...(record.name ? { name: record.name } : {}),
    ...(record.picture ? { picture: record.picture } : {}),
    exp: record.expiresAt,
  }
}

/**
 * Records a session and returns the signed cookie value that carries it.
 * Exported for tests, which need a signed-in person without a sign-in.
 */
export function issueSessionCookie(
  config: TAuthConfig,
  userId: string,
  profile: { email: string; name?: string; picture?: string },
): string {
  if (!config.sessions) throw new Error('sign-in is off')
  const record = config.sessions.create(userId, profile, SESSION_TTL_SEC)
  return signSession(config.secret, { sid: record.id, userId, ...profile, exp: record.expiresAt })
}

function getCookie(req: FastifyRequest, name: string): string | null {
  const header = req.headers.cookie ?? ''
  const match = header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))
  return match ? (match[1] ?? null) : null
}

/**
 * The signed-in person behind a request, from the session cookie, or null.
 * Always null when sign-in is off, because then there is nobody to be.
 */
export function readSession(config: TAuthConfig, req: FastifyRequest): { userId: string; email: string } | null {
  if (!config.enabled || !config.issuer) return null
  const session = liveSession(config, getCookie(req, COOKIE_NAME))
  return session ? { userId: session.userId, email: session.email } : null
}

function isProductionLike(): boolean {
  return process.env.NODE_ENV === 'production'
}

export interface TAuthOptions {
  /**
   * Asks Accord whether a person is still a member. Absent when this install
   * has no client credentials, and then nobody is checked.
   */
  checkMember?: (userId: string) => Promise<MemberCheck>
  log?: (message: string) => void
}

export interface TAuthControl {
  /**
   * Ends every session of one person, now: the records go, and every
   * connection that came in on one of them (sockets included) is closed.
   * Returns how many sessions ended.
   */
  endSessions(userId: string): number
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  config: TAuthConfig,
  options: TAuthOptions = {},
): Promise<TAuthControl> {
  // The connections each session holds, so ending a session also closes its
  // open sockets (logs, metrics, the shell). A socket's gate ran once, at the
  // upgrade, and nothing would stop it otherwise.
  const connections = new Map<string, Set<Socket>>()
  const control: TAuthControl = {
    endSessions(userId) {
      const ids = config.sessions?.revokeUser(userId) ?? []
      for (const id of ids) {
        for (const socket of connections.get(id) ?? []) socket.destroy()
        connections.delete(id)
      }
      return ids.length
    },
  }

  // Public config: always available so the UI can decide whether to
  // show a login screen or boot straight into the app.
  const publicConfig = async () => ({
    enabled: config.enabled,
    issuer: config.issuer,
    authOrigin: config.authOrigin,
    appId: config.appId,
  })
  app.get('/auth/accord/config', publicConfig)
  // The name before Accord replaced Platform. A tab still running the previous
  // release's UI asks here, so it answers for one release, then goes.
  app.get('/auth/platform/config', publicConfig)

  if (!config.enabled || !config.issuer) {
    // Auth disabled: no callback/me/logout, no pre-handler. Public app.
    return control
  }

  const accord = createAccordVerifier(config.issuer, config.appId)

  const callback = async (
    req: FastifyRequest<{ Body: { token?: string; expected_sub?: string } }>,
    reply: FastifyReply,
  ) => {
    const token = req.body?.token
    if (!token) return reply.code(400).send({ error: 'token_required' })

    // Multi-account rule 1 is in checkAccordToken: only tokens issued to THIS
    // app. A valid Accord token minted for a different relying party must not
    // open a session here.
    const verdict = await checkAccordToken(accord, token, config.appId)
    if (!verdict.ok) return reply.code(401).send({ error: verdict.error })
    const claims = verdict.claims

    // Multi-account rule 3: a silent renewal must come back as the same
    // subject. The UI passes expected_sub when it re-authenticates
    // non-interactively; a different account may only take over through an
    // explicit interactive switch (which sends no expectation).
    const expectedSub = req.body?.expected_sub
    if (expectedSub && claims.sub !== expectedSub) {
      return reply.code(409).send({ error: 'subject_mismatch' })
    }

    // A person Accord no longer counts as a member does not get in, even with a
    // token issued a moment before. When Accord cannot be asked, the token
    // decides alone, so a network blip does not lock anyone out of the house.
    if (options.checkMember) {
      const check = await options.checkMember(claims.sub)
      if (check.status === 'gone') return reply.code(403).send({ error: 'not_a_member' })
      if (check.status === 'unknown') options.log?.(`Accord membership check skipped at sign-in: ${check.reason}`)
    }

    // Re-read at every sign-in, so a changed avatar is picked up and a removed
    // one disappears. The session record is the only user record OpenBridge
    // keeps, apart from what each person has read in the bell.
    const picture = acceptPictureClaim(config.issuer, claims.picture)
    const name = acceptNameClaim(claims.name)
    const cookieValue = issueSessionCookie(config, claims.sub, {
      email: claims.email,
      ...(picture ? { picture } : {}),
      ...(name ? { name } : {}),
    })
    const parts = [`${COOKIE_NAME}=${cookieValue}`, 'HttpOnly', 'SameSite=Lax', 'Path=/', `Max-Age=${SESSION_TTL_SEC}`]
    if (isProductionLike()) parts.push('Secure')
    reply.header('Set-Cookie', parts.join('; '))
    return { ok: true, user: { id: claims.sub, email: claims.email, picture, name } }
  }
  app.post('/auth/accord/callback', callback)
  // The name before Accord replaced Platform, for one release (see the config route).
  app.post('/auth/platform/callback', callback)

  app.get('/auth/me', async (req, reply) => {
    const session = liveSession(config, getCookie(req, COOKIE_NAME))
    if (!session) return reply.code(401).send({ error: 'unauthenticated' })
    return { user: { id: session.userId, email: session.email, picture: session.picture, name: session.name } }
  })

  app.post('/auth/logout', async (req, reply) => {
    const session = liveSession(config, getCookie(req, COOKIE_NAME))
    if (session?.sid) config.sessions?.revoke(session.sid)
    const parts = [`${COOKIE_NAME}=`, 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0']
    if (isProductionLike()) parts.push('Secure')
    reply.header('Set-Cookie', parts.join('; '))
    return { ok: true }
  })

  // Gate /api/* and /ws/* when auth is enabled. Health and auth routes
  // are public so the Docker healthcheck and login flow keep working.
  app.addHook('onRequest', async (req, reply) => {
    if (!requiresSession(req.routeOptions?.url, req.url)) return

    const session = liveSession(config, getCookie(req, COOKIE_NAME))
    if (!session?.sid) {
      return reply.code(401).send({ error: 'unauthenticated' })
    }
    const socket = req.raw.socket
    let held = connections.get(session.sid)
    if (!held) connections.set(session.sid, (held = new Set()))
    if (!held.has(socket)) {
      held.add(socket)
      socket.once('close', () => {
        const set = connections.get(session.sid!)
        set?.delete(socket)
        if (set?.size === 0) connections.delete(session.sid!)
      })
    }
  })

  return control
}

const PUBLIC_PATHS = new Set(['/api/health'])

function isGatedPath(path: string): boolean {
  if (PUBLIC_PATHS.has(path)) return false
  return path === '/api' || path.startsWith('/api/') || path === '/ws' || path.startsWith('/ws/')
}

/**
 * Reduce a request path to the form the gate compares against, so that no
 * spelling of a protected path can slip past it: percent-encoding (applied any
 * number of times, including encoded slashes and dots), backslashes, repeated
 * slashes, dot segments, trailing dots on a segment and letter case all fold
 * away. Returns null when the path cannot be decoded.
 */
export function normalizeRequestPath(rawUrl: string): string | null {
  let path = rawUrl.split('?')[0]?.split('#')[0] ?? ''
  for (let i = 0; i < 5; i++) {
    let decoded: string
    try {
      decoded = decodeURIComponent(path)
    } catch {
      return null
    }
    if (decoded === path) break
    path = decoded
  }
  if (/%[0-9a-f]{2}/i.test(path)) return null

  const out: string[] = []
  for (const raw of path.replace(/\\/g, '/').toLowerCase().split('/')) {
    const segment = raw.trim()
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      out.pop()
      continue
    }
    // Some layers treat "api." and "api" as the same name, so the gate does too.
    out.push(segment.replace(/[.\s]+$/, '') || segment)
  }
  return '/' + out.join('/')
}

/**
 * Whether a request must carry a valid session.
 *
 * The decision rests on what the router matched, never on the raw URL alone.
 * The router decodes the path before matching, so a check on the raw string
 * let `/%61pi/plugins` reach `/api/plugins` (and `/%77s/shell` open a shell)
 * without a session. The matched route pattern is authoritative for anything
 * that reaches a handler. The normalized path is checked as well, so an
 * unmatched spelling of a protected path is refused rather than falling
 * through, and a future router option (case-insensitive matching, trailing
 * slash folding) cannot reopen the hole. A path that cannot be decoded is
 * refused.
 */
export function requiresSession(routeUrl: string | undefined, rawUrl: string): boolean {
  if (routeUrl !== undefined && isGatedPath(routeUrl)) return true
  const path = normalizeRequestPath(rawUrl)
  if (path === null) return true
  return isGatedPath(path)
}

/** Accord names the app in `app` and, since 2026-11-05, in `aud`. */
export function issuedToApp(claims: { app?: string; aud?: string | string[] }, appId: string | null): boolean {
  if (!appId) return false
  if (claims.app !== undefined) return claims.app === appId
  const aud = claims.aud
  return Array.isArray(aud) ? aud.includes(appId) : aud === appId
}

/**
 * Accord's token check, from @nubisco/accord-client: RS256 against the
 * issuer's published key ring, the exact issuer, the audience, and the shape
 * of a person's sign-in token (never a machine's, an agent's or an ID token).
 * `issuer` is the configured one with its trailing slash already trimmed
 * (loadAuthConfig), as the token's `iss` never has one.
 */
export function createAccordVerifier(issuer: string, appId: string | null): JwksVerifier {
  return new JwksVerifier({
    issuer,
    app: appId ?? '',
    jwksUri: `${issuer}/.well-known/jwks.json`,
    // Looked up at each call, not captured, so a test can stand in for Accord.
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    // Only for `iat` and `nbf`, so a Pi whose clock runs a little behind
    // Accord's still lets people in. `exp` gets no allowance (below).
    clockSkewSec: 60,
    jwksCacheTtlMs: 300_000,
    jwksRefetchMinIntervalMs: 30_000,
  })
}

export type TAccordVerdict = { ok: true; claims: AccordClaims } | { ok: false; error: 'invalid_token' | 'wrong_app' }

/**
 * The library's verdict, then the two checks the daemon made before it used
 * the library, kept so no token it refused gets in:
 *
 *  - `exp` with no clock allowance. The library allows a minute.
 *  - `issuedToApp`, where `app` decides when it is present. The library also
 *    accepts a token whose `aud` names this app when `app` names another.
 *
 * Answers `wrong_app` for a token issued to another app and `invalid_token`
 * for anything else, as before.
 */
export async function checkAccordToken(
  verifier: JwksVerifier,
  token: string,
  appId: string | null,
): Promise<TAccordVerdict> {
  const nowSec = Math.floor(Date.now() / 1000)
  let claims: AccordClaims
  try {
    claims = await verifier.verify(token)
  } catch (error) {
    // The audience is checked after the signature, the issuer and the expiry,
    // so the payload is Accord's own here. An expired token is still
    // `invalid_token`, whichever app it was for.
    if (error instanceof AccordTokenError && error.code === 'wrong_audience') {
      return { ok: false, error: expiresBy(token, nowSec) ? 'invalid_token' : 'wrong_app' }
    }
    return { ok: false, error: 'invalid_token' }
  }
  if (claims.exp < nowSec) return { ok: false, error: 'invalid_token' }
  if (!issuedToApp(claims, appId)) return { ok: false, error: 'wrong_app' }
  return { ok: true, claims }
}

/** Whether a token the library has already verified the signature of is past its `exp`. */
function expiresBy(token: string, nowSec: number): boolean {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as {
      exp?: unknown
    }
    return typeof payload.exp === 'number' && payload.exp < nowSec
  } catch {
    return true
  }
}
