import { describe, expect, it } from 'vitest'

import { BadSetting, settingsFrom } from '../src/settings.js'
import { networkOf, senderOf, uploadLimit } from '../src/uploads.js'

const DATABASE_URL = 'postgres://user:password@localhost/share'

describe('settingsFrom', () => {
  it('needs only a database', () => {
    expect(settingsFrom({ DATABASE_URL })).toEqual({
      databaseUrl: DATABASE_URL, host: '127.0.0.1', port: 8787, publicUrl: 'http://localhost:8787',
      linkLifeSeconds: 30 * 86_400, uploadsPerHour: 30, trustedProxies: 0,
    })
  })

  it('refuses a bad value and names the setting', () => {
    const bad = [
      {}, { PORT: 'x' }, { LINK_LIFE_DAYS: '-1' }, { LINK_LIFE_DAYS: '400' }, { UPLOADS_PER_HOUR: '0' }, { UPLOADS_PER_HOUR: '1.5' },
      { PUBLIC_URL: 'runs.example.com' }, { PUBLIC_URL: 'ftp://runs.example.com' },
    ]
    for (const env of bad) {
      const [name = 'DATABASE_URL'] = Object.keys(env)
      const all = name === 'DATABASE_URL' ? {} : { DATABASE_URL, ...env }
      expect(() => settingsFrom(all)).toThrow(BadSetting)
      expect(() => settingsFrom(all)).toThrow(name)
    }
  })

  it('takes the slash off a public address', () => {
    expect(settingsFrom({ DATABASE_URL, PUBLIC_URL: 'https://example.com/shared/' }).publicUrl).toBe('https://example.com/shared')
  })
})

describe('the upload limit', () => {
  it('counts one address by the hour', () => {
    const limit = uploadLimit(2)
    expect([limit.take('203.0.113.5', 0), limit.take('203.0.113.5', 1_000), limit.take('203.0.113.5', 2_000)]).toEqual([0, 0, 3_598])
    expect(limit.take('203.0.113.6', 2_000)).toBe(0)
    expect(limit.take('203.0.113.5', 3_600_000)).toBe(0)
  })

  it('treats an IPv6 /64 as one sender', () => {
    expect(networkOf('2001:db8:0:7::1')).toBe(networkOf('2001:0DB8:0:7:ffff:1:2:3'))
    expect(networkOf('2001:db8:0:7::1')).not.toBe(networkOf('2001:db8:0:8::1'))
    expect(networkOf('::1')).toBe('0:0:0:0')
    expect(networkOf('::ffff:203.0.113.5')).toBe('203.0.113.5')
  })

  it('believes only the entries its own proxies wrote', () => {
    expect(senderOf('10.0.0.1', '1.1.1.1, 203.0.113.5', 0)).toBe('10.0.0.1')
    expect(senderOf('10.0.0.1', '1.1.1.1, 203.0.113.5', 1)).toBe('203.0.113.5')
    expect(senderOf('10.0.0.1', '1.1.1.1, 203.0.113.5, 10.0.0.2', 2)).toBe('203.0.113.5')
    expect(senderOf('10.0.0.1', undefined, 1)).toBe('10.0.0.1')
    expect(senderOf('10.0.0.1', '203.0.113.5', 5)).toBe('203.0.113.5')
  })
})
