/**
 * Where the SDK keeps its state: `AsyncStorage`, or anything with the same three methods. They may be sync or
 * return promises.
 */
export interface WgoStorage {
  getItem(key: string): string | null | undefined | Promise<string | null | undefined>
  setItem(key: string, value: string): unknown
  removeItem(key: string): unknown
}

/** Keeps everything in memory (`memoryOnly`, no `storage`, tests). */
export class MemoryStorage implements WgoStorage {
  readonly items = new Map<string, string>()
  getItem(key: string): string | null {
    return this.items.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value)
  }
  removeItem(key: string): void {
    this.items.delete(key)
  }
}

/**
 * The SDK's view of the storage: the keys it uses are read once at start, then reads come from memory and writes go
 * to the storage in the background. [settled] waits for those writes (before a crash ends the app).
 */
export class Cache {
  private constructor(
    private readonly store: WgoStorage | null,
    private readonly m: Map<string, string>,
  ) {}

  private writes = new Set<Promise<unknown>>()

  static async open(store: WgoStorage | null, keys: string[]): Promise<Cache> {
    const m = new Map<string, string>()
    if (store) {
      await Promise.all(
        keys.map(async (k) => {
          try {
            const v = await store.getItem(k)
            if (typeof v === 'string') m.set(k, v)
          } catch { /* unreadable: start without it */ }
        }),
      )
    }
    return new Cache(store, m)
  }

  /** A cache that never touches a storage (tests, `memoryOnly`). */
  static memory(): Cache {
    return new Cache(null, new Map())
  }

  get(key: string): string | null {
    return this.m.get(key) ?? null
  }

  set(key: string, value: string): void {
    this.m.set(key, value)
    this.write(() => this.store?.setItem(key, value))
  }

  remove(key: string): void {
    this.m.delete(key)
    this.write(() => this.store?.removeItem(key))
  }

  private write(fn: () => unknown): void {
    if (!this.store) return
    try {
      const r = fn()
      if (r && typeof (r as Promise<unknown>).then === 'function') {
        const p: Promise<unknown> = (r as Promise<unknown>).then(
          (): void => void this.writes.delete(p),
          (): void => void this.writes.delete(p),
        )
        this.writes.add(p)
      }
    } catch { /* never throw into the app */ }
  }

  /** Resolves once the writes started so far are done. */
  settled(): Promise<void> {
    return Promise.all([...this.writes]).then(() => undefined)
  }
}
