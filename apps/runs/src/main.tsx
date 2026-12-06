import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { App } from './App'
import './fonts/fonts.css'
import { watchFocus } from './reader/sources/focus'
import { startReader } from './reader/start-reader'
import './styles/tokens.css'

const root = document.getElementById('root')
if (root === null) {
  throw new Error('Root element #root not found')
}

// One reader for the window's life; outside React, so StrictMode's second mount cannot start another.
const reader = '__TAURI_INTERNALS__' in window ? startReader() : null
// A focus five minutes or more after the last scan finished asks for a rescan.
if (reader !== null) watchFocus(reader.client, window, () => Date.now())

createRoot(root).render(
  <StrictMode>
    <App reader={reader} />
  </StrictMode>,
)
