import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import styles from './styles.css?raw'
import { App } from './App.tsx'

const styleEl = document.createElement('style')
styleEl.textContent = styles
document.head.appendChild(styleEl)

const root = document.getElementById('root')
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}
