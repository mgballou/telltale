import { resolve } from 'node:path'

import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  // Tailwind's Lightning CSS pass rewrites token values (300ms as .3s, rgba(255, 255, 255, 0.035)
  // as #ffffff09, #FFFFFF as #fff), which breaks Canvas code that reads tokens through
  // getComputedStyle. WebView2 is current Chromium, so the CSS needs no lowering.
  plugins: [react(), tailwindcss({ optimize: false })],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'src'),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Keep token values exactly as tokens.css writes them (see the Tailwind note above).
    cssMinify: false,
  },
})
