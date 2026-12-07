import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'path';

const isCapacitorBuild = process.env.CAPACITOR_BUILD === 'true';

export default defineConfig({
  ...(isCapacitorBuild
    ? {
        define: {
          'import.meta.env.VITE_APP_URL': JSON.stringify(
            process.env.CAPACITOR_APP_URL?.trim() || 'https://fall-split.vercel.app'
          ),
        },
      }
    : {}),
  plugins: [
    react(),
    VitePWA({
      disable: isCapacitorBuild,
      registerType: 'autoUpdate',
      // Inject exactly one registration script; the app does not register the
      // same service worker manually from its entry point.
      injectRegister: 'script',
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      injectManifest: {
        sourcemap: false,
        globPatterns: ['**/*.{js,css,html,ico,png,svg,webp,woff,woff2}'],
      },
      includeAssets: ['favicon.svg', 'apple-touch-icon.png', 'icons/*.png', 'screenshots/*.png'],
      manifest: {
        id: '/',
        name: 'Fall Split',
        short_name: 'Fall Split',
        description: 'Simple, fast bill splitting for friends',
        theme_color: '#09090b',
        background_color: '#09090b',
        display: 'standalone',
        display_override: ['standalone', 'minimal-ui'],
        orientation: 'portrait-primary',
        scope: '/',
        start_url: '/',
        lang: 'en',
        categories: ['finance', 'utilities'],
        shortcuts: [
          {
            name: 'Add expense',
            short_name: 'Add',
            description: 'Split a new shared expense',
            url: '/expenses/new',
            icons: [{ src: '/icons/icon-192x192.png', sizes: '192x192', type: 'image/png' }],
          },
          {
            name: 'Friends',
            short_name: 'Friends',
            description: 'View balances with friends',
            url: '/friends',
            icons: [{ src: '/icons/icon-192x192.png', sizes: '192x192', type: 'image/png' }],
          },
          {
            name: 'Activity',
            short_name: 'Activity',
            description: 'View recent expenses and settlements',
            url: '/activity',
            icons: [{ src: '/icons/icon-192x192.png', sizes: '192x192', type: 'image/png' }],
          },
        ],
        icons: [
          { src: '/icons/icon-72x72.png', sizes: '72x72', type: 'image/png' },
          { src: '/icons/icon-96x96.png', sizes: '96x96', type: 'image/png' },
          { src: '/icons/icon-128x128.png', sizes: '128x128', type: 'image/png' },
          { src: '/icons/icon-144x144.png', sizes: '144x144', type: 'image/png' },
          { src: '/icons/icon-152x152.png', sizes: '152x152', type: 'image/png' },
          { src: '/icons/icon-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          {
            src: '/icons/icon-192x192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'maskable',
          },
          { src: '/icons/icon-384x384.png', sizes: '384x384', type: 'image/png' },
          { src: '/icons/icon-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          {
            src: '/icons/icon-512x512-maskable.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
        share_target: {
          action: '/expenses/new',
          method: 'GET',
          params: {
            title: 'title',
            text: 'text',
            url: 'url',
          },
        },
        screenshots: [
          {
            src: '/screenshots/desktop-home.png',
            sizes: '1280x720',
            type: 'image/png',
            form_factor: 'wide',
            label: 'Fall Split desktop home balances and recent expenses',
          },
          {
            src: '/screenshots/mobile-home.png',
            sizes: '390x844',
            type: 'image/png',
            form_factor: 'narrow',
            label: 'Fall Split mobile home balances and quick split view',
          },
        ],
      },
      devOptions: {
        enabled: false,
      },
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  build: {
    target: 'es2020',
    sourcemap: false,
    rollupOptions: {
      output: {
        // Use rolldown native codeSplitting groups with explicit priorities so
        // React runtime stays in 'vendor' and lazy-loaded 'forms' is not preloaded.
        codeSplitting: {
          groups: [
            {
              name: 'vendor',
              test: /[\\/]node_modules[\\/](react|react-dom|react-router-dom|react-router|scheduler)[\\/]/,
              priority: 20,
            },
            {
              name: 'supabase',
              test: /[\\/]node_modules[\\/]@supabase[\\/]/,
              priority: 15,
            },
            {
              name: 'math',
              test: /[\\/]node_modules[\\/]decimal\.js[\\/]/,
              priority: 15,
            },
            {
              name: 'forms',
              test: /[\\/]node_modules[\\/](react-hook-form|zod|@hookform)[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
  optimizeDeps: {
    include: ['decimal.js', 'idb'],
  },
});
