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

/** Every outside address the log names, once each. Reads text, so a log cut short still counts. */
export function outsideRequests(log: string): string[] {
  const found = new Set<string>()
  for (const match of log.matchAll(/"(?:url|original_url)":"((?:[^"\\]|\\.)*)"/g)) {
    const address = match[1] ?? ''
    if (isOutside(address)) found.add(address)
  }
  return [...found]
}
