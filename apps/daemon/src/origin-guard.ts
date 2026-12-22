/**
 * Keeps other websites out of the bridge's API and sockets.
 *
 * A bridge answers on the home network, and the browser of anyone at home can
 * reach it. Without sign-in nothing else stops a page on another site from
 * calling the API or opening the terminal socket from that browser. CORS does
 * not cover a WebSocket, and it only hides a response: the request itself, a
 * POST that switches a device or runs a command, still lands. With sign-in on,
 * a `SameSite=Lax` cookie still travels between subdomains of one site. So
 * every `/api` and `/ws` request that a browser marks as coming from another
 * site is refused, signed in or not.
 *
 * Left alone: requests with no `Origin` (curl, scripts on the bridge, a
 * same-site navigation), which the session gate governs, and the paths that
 * exist to be called from elsewhere (`/mcp`, OAuth and discovery, sign-in).
 *
 * A second check covers DNS rebinding, where a site points its own name at
 * the bridge's address after its page has loaded. The browser then treats the
 * bridge as that site, so the page's requests look same-site, and most carry
 * no `Origin` at all. What gives them away is `Host`, which still reads the
 * site's name. Without sign-in, a guarded request is therefore answered only
 * when `Host` is an address a home network gives a machine, or the one in
 * OPENBRIDGE_PUBLIC_URL. With sign-in on the check is not needed: the
 * session cookie belongs to the bridge's real address and never travels to
 * another name.
 */

import { isIP } from 'node:net'
import { hostname } from 'node:os'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { requiresSession } from './auth.js'

/**
 * A header as one whole value. Never the first of a comma-separated list: a
 * comma is legal in a URL host, so `localhost,evil.example` is one name, and
 * reading only what comes before the comma would take it for `localhost`.
 */
function wholeHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value.join(',') : value
  return raw?.trim().toLowerCase() || undefined
}

/** A host as a browser sends it: a name or an address, and perhaps a port. Nothing else. */
const HOST_SHAPE = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(:\d+)?$/

/** The host of OPENBRIDGE_PUBLIC_URL, when it is set and can be read. */
function publicHost(): string | undefined {
  const configured = process.env.OPENBRIDGE_PUBLIC_URL?.trim()
  if (!configured) return undefined
  try {
    return new URL(configured).host.toLowerCase() || undefined
  } catch {
    // A malformed address only narrows what is accepted.
    return undefined
  }
}

/**
 * Whether a request comes from this bridge's own page, or from no page at all.
 *
 * The page's host is compared with the host the request was addressed to,
 * and with OPENBRIDGE_PUBLIC_URL, which the person running the bridge sets
 * when a proxy or tunnel rewrites `Host`.
 *
 * `X-Forwarded-Host` is deliberately not trusted. A page on any site may set
 * it on its own requests, so it says nothing about a proxy: a site that named
 * itself there would pass as the bridge's own page.
 */
export function isOwnOrigin(req: FastifyRequest): boolean {
  const origin = wholeHeader(req.headers.origin)
  if (!origin) return true
  let originHost: string
  try {
    originHost = new URL(origin).host.toLowerCase()
  } catch {
    return false
  }
  const hosts = [wholeHeader(req.headers.host), publicHost()]
  return hosts.some((host) => host !== undefined && host === originHost)
}

/** Names no public site can hold, so no site can point one at the bridge. */
const LOCAL_SUFFIXES = ['.localhost', '.local', '.lan', '.internal', '.home.arpa']

/**
 * Whether a `Host` header names this machine the way a home network does: an
 * IP address, `localhost`, the machine's own name, a name with no dot, or a
 * name under a suffix kept for private networks. A site on the internet can
 * make none of these resolve to the bridge under its own origin.
 */
export function isLocalHost(host: string | undefined): boolean {
  if (!host || !HOST_SHAPE.test(host.toLowerCase())) return false
  let name: string
  try {
    name = new URL(`http://${host}`).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return false
  }
  if (!name) return false
  if (isIP(name.replace(/^\[|\]$/g, '')) !== 0) return true
  if (name === 'localhost' || name === hostname().toLowerCase()) return true
  if (!name.includes('.')) return true
  return LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix))
}

/** Whether the request was addressed to this bridge and not to another site's name. */
export function isOwnHost(req: FastifyRequest): boolean {
  const host = wholeHeader(req.headers.host)
  if (isLocalHost(host)) return true
  return host !== undefined && host === publicHost()
}

export interface OriginGuardOptions {
  /**
   * Whether sign-in gates the API. When it does, the `Host` check is skipped:
   * a session is what a rebound page cannot have.
   */
  signIn?: boolean
}

/** Refuses `/api` and `/ws` requests from another site's page, with 403. */
export function registerOriginGuard(app: FastifyInstance, options: OriginGuardOptions = {}): void {
  app.addHook('onRequest', async (req, reply) => {
    // The same paths the session gate covers, so no spelling of one slips past.
    if (!requiresSession(req.routeOptions?.url, req.url)) return
    if (!isOwnOrigin(req)) {
      req.log.warn(`Refused ${req.method} ${req.url} from origin ${String(req.headers.origin)}`)
      return reply.code(403).send({ error: 'origin not allowed' })
    }
    if (options.signIn || isOwnHost(req)) return
    req.log.warn(
      `Refused ${req.method} ${req.url} addressed to host ${String(req.headers.host)}. Set OPENBRIDGE_PUBLIC_URL if this is the bridge's address.`,
    )
    return reply.code(403).send({
      error: 'host not allowed',
      hint: 'Set OPENBRIDGE_PUBLIC_URL to the address this bridge is reached at.',
    })
  })
}
