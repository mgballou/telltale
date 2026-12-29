/** The server's settings, read once from the environment. */

export interface Settings {
  readonly databaseUrl: string
  readonly host: string
  readonly port: number
  /** The address links start with, with no slash on the end. */
  readonly publicUrl: string
  readonly linkLifeSeconds: number
  readonly uploadsPerHour: number
  /** How many proxies of yours stand in front. 0 believes no `X-Forwarded-For`. */
  readonly trustedProxies: number
}

export class BadSetting extends Error {
  constructor(name: string, rule: string) {
    super(`${name} must be ${rule}.`)
    this.name = 'BadSetting'
  }
}

type Env = Readonly<Record<string, string | undefined>>

/** A setting's text. One left empty counts as not set. */
function textFrom(env: Env, name: string): string | undefined {
  const text = env[name]?.trim()
  return text === '' ? undefined : text
}

function numberFrom(env: Env, name: string, fallback: number, min: number, max: number, whole = true): number {
  const text = textFrom(env, name)
  if (text === undefined) return fallback
  const value = Number(text)
  if (!Number.isFinite(value) || value < min || value > max || (whole && !Number.isInteger(value))) {
    throw new BadSetting(name, `a ${whole ? 'whole ' : ''}number from ${String(min)} to ${String(max)}`)
  }
  return value
}

function webAddress(text: string): string {
  const url = URL.canParse(text) ? new URL(text) : null
  if (url === null || !['http:', 'https:'].includes(url.protocol) || url.search !== '' || url.hash !== '') {
    throw new BadSetting('PUBLIC_URL', 'an http or https address, such as https://runs.example.com')
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
}

const SECONDS_A_DAY = 24 * 60 * 60

export function settingsFrom(env: Env): Settings {
  const databaseUrl = textFrom(env, 'DATABASE_URL')
  if (databaseUrl === undefined) throw new BadSetting('DATABASE_URL', 'a Postgres address, such as postgres://user:password@host/name')
  const port = numberFrom(env, 'PORT', 8787, 0, 65_535)
  return {
    databaseUrl,
    host: textFrom(env, 'HOST') ?? '127.0.0.1',
    port,
    publicUrl: webAddress(textFrom(env, 'PUBLIC_URL') ?? `http://localhost:${String(port)}`),
    // A part of a day is allowed, so a short life can be tried out.
    linkLifeSeconds: Math.max(1, Math.round(numberFrom(env, 'LINK_LIFE_DAYS', 30, 0, 365, false) * SECONDS_A_DAY)),
    uploadsPerHour: numberFrom(env, 'UPLOADS_PER_HOUR', 30, 1, 1_000_000),
    trustedProxies: numberFrom(env, 'TRUSTED_PROXIES', 0, 0, 10),
  }
}
