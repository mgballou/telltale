// shadcn's class-name helper: join conditional classes, then let tailwind-merge drop the
// classes a later one overrides.

import { clsx, type ClassValue } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

// The type roles in src/styles/tokens.css (text-data, text-micro ...) are font sizes. Without
// this, tailwind-merge reads `text-data` as a color and drops it beside `text-rx-fg`.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ['hero-kpi', 'h1', 'kpi', 'brand', 'body', 'data', 'micro'],
    },
  },
})

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}
