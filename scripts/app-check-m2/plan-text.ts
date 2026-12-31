/// <reference lib="dom" />
// No Project drawer text reads out a plan or its window. Source names, model names and run titles
// come from the person's logs and may hold any word, so they are left out of what is read.
import { strict as assert } from 'node:assert'

/** The drawer's text without the names from the logs. Runs in the page, so it uses nothing outside itself. */
function appText(drawer: Element): string {
  const copy = drawer.cloneNode(true) as Element
  const logNames = [
    '[data-testid="color-legend"]',
    '[aria-label="BY MODEL"] [role="list"]',
    'tbody',
    '[aria-label="Costliest runs"] button [data-slot="cost-label"]',
    '[aria-label="Cost by model"] [data-slot="cost-label"]',
  ]
  for (const names of copy.querySelectorAll(logNames.join(', '))) names.remove()
  return copy.textContent
}

/** `drawer` is a Playwright locator, or anything that runs a function on the drawer's element. */
export async function assertNoPlanText(drawer: { evaluate(read: (el: Element) => string): Promise<string> }): Promise<void> {
  assert.doesNotMatch(await drawer.evaluate(appText), /window %|plan/i, 'The drawer shows a plan figure')
}
