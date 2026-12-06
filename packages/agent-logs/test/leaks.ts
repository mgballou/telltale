/**
 * What counts as a leak in a fixture or a generated corpus: the current user's name or home,
 * a real-looking path, id or email, a real project name or a source repository. The Codex
 * fixture test proves it fails on planted leaks; the corpus generator's test
 * (`scripts/app-check/test/corpus.test.ts`) runs its output through it.
 */

const PLACEHOLDER_HOME = '/home/dev'
// `runner` is the account on GitHub's hosted machines, and a word this code uses for Claude, Codex
// and Antigravity; as a name it says nothing. Its home path is still caught below.
const PLACEHOLDER_USERS: ReadonlySet<string> = new Set(['dev', 'example', 'runner'])

/** Names from the daemon that wrote the source logs. A fixture names none of them. */
const REAL_NAMES: readonly string[] = [
  'larkspur',
  'pool-alder',
  'pool-birch',
  'pool-cedar',
  'shop-open-prs',
  'kit-drafts',
]

/** The repositories these were lifted from. A test file names them as its source; a line does not. */
const SOURCE_REPOS: readonly string[] = ['helm-core', 'orrery', 'wickmere']

export const reposIn = (text: string): readonly string[] =>
  SOURCE_REPOS.filter((name) => text.toLowerCase().includes(name))

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

interface Leak { readonly what: string; readonly found: string }

export function leaksIn(
  text: string,
  who: { readonly username: string; readonly home: string },
): readonly Leak[] {
  const leaks: Leak[] = []

  if (who.username.length > 0 && !PLACEHOLDER_USERS.has(who.username)) {
    const asWord = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(who.username)}(?![A-Za-z0-9])`, 'i')
    const hit = asWord.exec(text)
    if (hit !== null) leaks.push({ what: 'the current user’s name', found: hit[0] })
  }

  if (who.home.length > 1 && who.home !== PLACEHOLDER_HOME && text.includes(who.home)) {
    leaks.push({ what: 'the current user’s home path', found: who.home })
  }

  for (const marker of ['/Users/', '/private/']) {
    if (text.includes(marker)) leaks.push({ what: `a ${marker} path`, found: marker })
  }

  for (const hit of text.matchAll(/\/home\/(?!dev\/)[^"\s/]*/g)) {
    leaks.push({ what: 'a /home/ path other than /home/dev/', found: hit[0] })
  }

  for (const name of REAL_NAMES) {
    if (text.toLowerCase().includes(name)) leaks.push({ what: 'a real name', found: name })
  }

  /** A session id is a placeholder: all zeros but for its last group. */
  const uuids = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
  for (const hit of text.matchAll(uuids)) {
    if (!hit[0].startsWith('00000000-0000-')) leaks.push({ what: 'a real-looking id', found: hit[0] })
  }

  for (const hit of text.matchAll(/[\w.+-]+@[\w-]+\.[\w.]+/g)) {
    if (!hit[0].endsWith('@example.com')) leaks.push({ what: 'an email address', found: hit[0] })
  }

  return leaks
}
