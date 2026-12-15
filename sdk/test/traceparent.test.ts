import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as A from '../src/index'
import { cfg, mockFetch } from './helpers'

const TP = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/

beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); mockFetch() })
afterEach(() => { A.shutdown(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('traceparent()', () => {
  it('is null before init and after shutdown', () => {
    expect(A.traceparent()).toBeNull()
    A.init(cfg())
    A.shutdown()
    expect(A.traceparent()).toBeNull()
  })

  it('returns a sampled W3C traceparent whose trace id starts with the pageview id', () => {
    A.init(cfg({ autocapture: { clicks: false, errors: false, http: false, pageviews: true, vitals: false } }))
    const tp = A.traceparent()!
    expect(tp).toMatch(TP)
    expect(A.traceparent()).not.toBe(tp) // fresh ids each call
    expect(A.traceparent()!.slice(3, 19)).toBe(tp.slice(3, 19)) // same cause
  })

  it('is null when tracePropagation is off', () => {
    A.init(cfg({ tracePropagation: false }))
    expect(A.traceparent()).toBeNull()
  })
})
