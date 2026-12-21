import type { Cache } from './storage'
import { uuid } from './util'

interface Rec {
  id: string
  last: number
  sampled: boolean
}

export const SESSION_KEYS = ['wgo:aid', 'wgo:uid', 'wgo:um', 'wgo:sid']

/** Anonymous id, user id and the current session (same storage keys and rules as the web, Flutter and Kotlin SDKs). */
export class Session {
  aid: string
  uid: string | null
  /** The user id came from the app's `identify`. */
  manual: boolean
  private cur: Rec | null = null
  private wrote = 0

  constructor(
    private readonly timeout: number,
    private readonly sampleRate: number,
    private readonly store: Cache,
  ) {
    let a = store.get('wgo:aid')
    if (!a) store.set('wgo:aid', (a = uuid()))
    this.aid = a
    this.uid = store.get('wgo:uid') || null
    this.manual = this.uid !== null && store.get('wgo:um') === '1'
  }

  private read(): Rec | null {
    try {
      const j = JSON.parse(this.store.get('wgo:sid') ?? 'null')
      if (j && typeof j.id === 'string' && typeof j.last === 'number') return { id: j.id, last: j.last, sampled: j.smp === 1 }
    } catch { /* corrupt */ }
    return null
  }

  private write(r: Rec): void {
    this.wrote = Date.now()
    this.store.set('wgo:sid', JSON.stringify({ id: r.id, last: r.last, smp: r.sampled ? 1 : 0 }))
  }

  /** No activity for longer than the timeout: the next event starts a new session. */
  get expired(): boolean {
    const r = this.cur ?? this.read()
    return !r || Date.now() - r.last > this.timeout
  }

  /** Marks activity; rotates the session after the timeout. Sampling is decided once per session. */
  touch(): { id: string; sampled: boolean } {
    const now = Date.now()
    let r = this.cur ?? this.read() // the stored one continues a session across an app restart
    let fresh = false
    if (!r || now - r.last > this.timeout) {
      r = { id: uuid(), last: now, sampled: this.sampleRate >= 1 || Math.random() < this.sampleRate }
      fresh = true
    } else {
      r.last = now
    }
    this.cur = r
    if (fresh || now - this.wrote >= 1000) this.write(r)
    return { id: r.id, sampled: r.sampled }
  }

  /** Writes the last activity now (the app is going to the background; writes are otherwise throttled). */
  save(): void {
    if (this.cur) this.write(this.cur)
  }

  identify(id: string): void {
    this.uid = id
    this.manual = true
    this.store.set('wgo:uid', id)
    this.store.set('wgo:um', '1')
  }

  /** Forget the user and start over as a new anonymous visitor with a new session (logout). */
  reset(): void {
    this.aid = uuid()
    this.store.set('wgo:aid', this.aid)
    this.uid = null
    this.cur = null
    this.manual = false
    this.store.remove('wgo:uid')
    this.store.remove('wgo:um')
    this.store.remove('wgo:sid')
  }
}
