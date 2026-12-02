import React from 'react'
import {createRoot} from 'react-dom/client'
import './utils/monacoSetup'
import './style.css'
import App from './App'
import { ErrorBoundary } from './components/ErrorBoundary'

// Prevent global full-page zoom (Ctrl+Wheel, pinch, Ctrl +/-/0) while allowing element-level canvas zoom
window.addEventListener(
  'wheel',
  (e: WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
    }
  },
  { passive: false }
);
window.addEventListener('keydown', (e: KeyboardEvent) => {
  if ((e.ctrlKey || e.metaKey) && ['+', '=', '-', '_', '0'].includes(e.key)) {
    e.preventDefault();
  }
});
window.addEventListener('gesturestart', (e: Event) => e.preventDefault());
window.addEventListener('gesturechange', (e: Event) => e.preventDefault());

const container = document.getElementById('root')

const root = createRoot(container!)

root.render(
    <React.StrictMode>
        <ErrorBoundary>
            <App/>
        </ErrorBoundary>
    </React.StrictMode>
)
