// Reads the addresses out of a Chromium net log (`--log-net-log`).

/** Hosts that never leave the PC: the app's own pages and commands, and loopback. */
const LOCAL_HOSTS = new Set(['tauri.localhost', 'ipc.localhost', 'asset.localhost', 'localhost', '127.0.0.1', '[::1]'])

export function isOutside(address: string): boolean {
  if (!/^(https?|wss?|ftp):/i.test(address)) return false
  try {
    return !LOCAL_HOSTS.has(new URL(address).hostname)
  } catch {
    return false
  }
}

/** Every outside address the log asks for, and every outside name it looks up, once each. Reads text, so a log cut short still counts. */
export function outsideRequests(log: string): string[] {
  const found = new Set<string>()
  for (const [, key, value = ''] of log.matchAll(/"(url|original_url|host)":"((?:[^"\\]|\\.)*)"/g)) {
    if (key !== 'host') {
      if (isOutside(value)) found.add(value)
      continue
    }
    // A name lookup leaves the PC even when no request follows, as proxy discovery (`wpad`) does.
    const address = value.includes('://') ? value : `http://${value}`
    if (isOutside(address)) found.add(`lookup of ${new URL(address).hostname}`)
  }
  return [...found]
}
