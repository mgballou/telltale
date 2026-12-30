/** What a page may load: its own style sheet, allowed by its hash, and nothing else. */

import { createHash } from 'node:crypto'

import { STYLE } from 'run-share/page'

export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  `style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')
