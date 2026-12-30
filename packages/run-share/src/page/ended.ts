/** What a link shows once its run is gone, or if it never had one. */

import { documentOf } from './document.js'
import { html } from './html.js'

export const endedPage = (): string =>
  documentOf(
    'No run here',
    html`<main class="ended">
<h1>There is no run here</h1>
<p>This link may have ended, or its sender deleted it. Ask them for a new one.</p>
</main>`,
  )
