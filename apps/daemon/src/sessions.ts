/**
 * Dashboard sessions the daemon can end before their cookie expires.
 *
 * The session cookie is signed, so on its own it stays valid until it expires,
 * whatever happens to the person in Accord. Each cookie therefore carries a
 * session id, and a session counts only while its id is in this file. Ending
 * a session is removing its id.
 *
 * Also kept here: what Accord last said about the person (email, name,
 * picture), so a change made in Accord reaches the dashboard without a new
 * sign-in.
 *
 * One small JSON file, `sessions.json` in the state directory, written
 * atomically with mode 600. It holds ids and profile fields, never a secret.
 */

import { randomBytes } from 'crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname } from 'path'

export interface SessionProfile {
  email: string
  name?: string
  picture?: string
}

export interface SessionRecord extends SessionProfile {
  id: string
  userId: string
  /** Unix seconds. */
  createdAt: number
  /** Unix seconds, the same moment the cookie expires. */
  expiresAt: number
}

export class SessionStore {
  private sessions = new Map<string, SessionRecord>()

  constructor(
    private readonly path: string,
    private readonly clock: () => number = Date.now,
  ) {
    this.load()
  }

  private nowSec(): number {
    return Math.floor(this.clock() / 1000)
  }

  private load(): void {
    try {
      if (!existsSync(this.path)) return
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as { sessions?: SessionRecord[] }
      for (const s of raw.sessions ?? []) {
        if (s && typeof s.id === 'string' && typeof s.userId === 'string') this.sessions.set(s.id, s)
      }
    } catch {
      // A torn or hand-broken file ends every session: people sign in again,
      // which is the safe way to fail.
      this.sessions.clear()
    }
  }

  private save(): void {
    const now = this.nowSec()
    for (const [id, s] of this.sessions) if (s.expiresAt <= now) this.sessions.delete(id)
    try {
      const dir = dirname(this.path)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      const tmp = `${this.path}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ sessions: [...this.sessions.values()] }), { mode: 0o600 })
      try {
        chmodSync(tmp, 0o600)
      } catch {
        // best effort: chmod fails on non-POSIX volumes
      }
      renameSync(tmp, this.path)
    } catch {
      // The in-memory list stays right. A failed write costs the sessions at
      // the next restart, and they sign in again.
    }
  }

  /** Records a new session and returns its id. */
  create(userId: string, profile: SessionProfile, ttlSec: number): SessionRecord {
    const now = this.nowSec()
    const record: SessionRecord = {
      id: randomBytes(18).toString('base64url'),
      userId,
      ...profile,
      createdAt: now,
      expiresAt: now + ttlSec,
    }
    this.sessions.set(record.id, record)
    this.save()
    return record
  }

  /** The session, while it exists and has not expired. */
  get(id: string): SessionRecord | null {
    const s = this.sessions.get(id)
    if (!s || s.expiresAt <= this.nowSec()) return null
    return s
  }

  /** Ends one session. */
  revoke(id: string): boolean {
    const existed = this.sessions.delete(id)
    if (existed) this.save()
    return existed
  }

  /** Ends every session of one person and returns their ids. */
  revokeUser(userId: string): string[] {
    const ids = [...this.sessions.values()].filter((s) => s.userId === userId).map((s) => s.id)
    for (const id of ids) this.sessions.delete(id)
    if (ids.length > 0) this.save()
    return ids
  }

  /** Applies what Accord now says about a person to all of their sessions. */
  updateProfile(userId: string, profile: SessionProfile): void {
    let changed = false
    for (const s of this.sessions.values()) {
      if (s.userId !== userId) continue
      if (s.email === profile.email && s.name === profile.name && s.picture === profile.picture) continue
      s.email = profile.email
      if (profile.name) s.name = profile.name
      else delete s.name
      if (profile.picture) s.picture = profile.picture
      else delete s.picture
      changed = true
    }
    if (changed) this.save()
  }

  /** The people with at least one live session. */
  activeUserIds(): string[] {
    const now = this.nowSec()
    return [...new Set([...this.sessions.values()].filter((s) => s.expiresAt > now).map((s) => s.userId))]
  }
}
