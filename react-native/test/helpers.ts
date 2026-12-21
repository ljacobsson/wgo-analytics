import { WgoClient } from '../src/client'
import type { WgoConfig } from '../src/config'
import { Cache, MemoryStorage } from '../src/storage'

export const ENDPOINT = 'https://wgo.test'
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

type Batch = { k: string; a: string; sentAt: number; ctx: Record<string, unknown>; e: Record<string, any>[] }

/** A fake ingest endpoint: records every batch and answers with `status` (rejects when it returns -1). */
export class FakeIngest {
  requests: { url: string; type: string; batch: Batch }[] = []
  statuses: number[] = []
  constructor(public status: (i: number) => number = () => 202) {}

  send = async (url: string, body: string, type: string): Promise<number> => {
    const code = this.status(this.requests.length)
    this.requests.push({ url, type, batch: JSON.parse(body) })
    this.statuses.push(code)
    if (code < 0) throw new Error('offline')
    return code
  }

  get events(): Record<string, any>[] {
    return this.requests.flatMap((r, i) => (this.statuses[i] >= 200 && this.statuses[i] < 300 ? r.batch.e : []))
  }

  ofType(t: string): Record<string, any>[] {
    return this.events.filter((e) => e.t === t)
  }
}

export const cfg = (c: Partial<WgoConfig> = {}): WgoConfig => ({ writeKey: 'wk_test', endpoint: `${ENDPOINT}/`, release: '1.2.3', ...c })

/** A client on `storage` (a MemoryStorage by default), started the way `Wgo.init` starts it. */
export async function newClient(ingest: FakeIngest, c: Partial<WgoConfig> = {}, storage = new MemoryStorage()): Promise<WgoClient> {
  const cache = await Cache.open(storage, ['wgo:aid', 'wgo:uid', 'wgo:um', 'wgo:sid', WgoClient.queueKey('wk_test')])
  return new WgoClient(cfg({ storage, ...c }), cache, { ua: 'test' }, ingest.send)
}

/** Advance fake time, letting promises (sends) settle along the way. */
export async function elapse(ms: number): Promise<void> {
  const { vi } = await import('vitest')
  await vi.advanceTimersByTimeAsync(ms)
}
