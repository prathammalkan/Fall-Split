import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './app/App';
import { AuthProvider } from './features/auth/AuthContext';
import { initTheme } from './lib/theme';
import './index.css';

initTheme();

// Reload once per browser tab session if a stale lazy chunk fails to load after a SW update.
const PRELOAD_RELOAD_KEY = 'fall_split_preload_reloaded';
window.addEventListener('vite:preloadError', (event) => {
  try {
    if (window.sessionStorage.getItem(PRELOAD_RELOAD_KEY) === '1') {
      return;
    }
    window.sessionStorage.setItem(PRELOAD_RELOAD_KEY, '1');
    event.preventDefault();
    window.location.reload();
  } catch {
    // Avoid an infinite reload loop if sessionStorage is unavailable
  }
});

const root = document.getElementById('root');
if (!root) throw new Error('Root element not found');

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <App />
      </AuthProvider>
    </BrowserRouter>
  </React.StrictMode>
);
