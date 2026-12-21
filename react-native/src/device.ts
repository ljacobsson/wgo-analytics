import { Dimensions, I18nManager, Platform } from 'react-native'

/**
 * A user agent the WGO backend's parser reads as this platform, phone or tablet (backend/src/lib/ua.ts):
 * `wgo-react-native/0.1.0 (Linux; Android 15; Mobile)`, `(iPhone; iOS 18.2)`, `(iPad; iOS 18.2)`.
 */
export function userAgent(sdk: string, os: string, version: string, tablet: boolean): string {
  const device = os === 'android' ? `Linux; Android ${version}${tablet ? '' : '; Mobile'}`
    : os === 'ios' ? `${tablet ? 'iPad' : 'iPhone'}; iOS ${version}`
    : os === 'macos' ? 'Macintosh; Mac OS X'
    : os === 'windows' ? 'Windows'
    : os
  return `${sdk} (${device})`
}

/** Batch context from the device: user agent, language and screen size in dp (the web's CSS pixels). */
export function deviceContext(sdk: string): Record<string, unknown> {
  const ctx: Record<string, unknown> = {}
  let tablet = false
  try {
    const s = Dimensions.get('screen')
    if (s.width > 0 && s.height > 0) {
      ctx.sw = Math.round(s.width)
      ctx.sh = Math.round(s.height)
      // Material's breakpoint: a shortest side of 600 dp or more is a tablet
      tablet = Math.min(s.width, s.height) >= 600
    }
  } catch { /* partial context is fine */ }
  try {
    const lang = Intl.DateTimeFormat().resolvedOptions().locale
    if (lang && lang !== 'und') ctx.lang = lang
  } catch { /* no Intl */ }
  if (!ctx.lang) {
    try {
      const id = (I18nManager.getConstants?.() as { localeIdentifier?: string } | undefined)?.localeIdentifier
      if (id) ctx.lang = id.replace(/_/g, '-')
    } catch { /* no locale */ }
  }
  let version = String(Platform.Version ?? '')
  if (Platform.OS === 'android') {
    // Platform.Version is the API level there (35); the release is what the web's user agents carry (15)
    const rel = (Platform.constants as { Release?: string } | undefined)?.Release
    if (rel) version = rel
  }
  if (Platform.OS === 'ios') tablet = (Platform as { isPad?: boolean }).isPad === true
  ctx.ua = userAgent(sdk, Platform.OS, version, tablet)
  return ctx
}
