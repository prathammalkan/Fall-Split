import { describe, expect, it } from 'vitest';
import viteConfigSource from '../../vite.config.ts?raw';
import indexHtmlSource from '../../index.html?raw';

describe('PWA manifest, Workbox, and mobile shell config', () => {
  it('declares standalone display, id, shortcuts, and any+maskable icons in vite.config.ts', () => {
    expect(viteConfigSource).toContain("id: '/'");
    expect(viteConfigSource).toContain("display: 'standalone'");
    expect(viteConfigSource).toContain("display_override: ['standalone', 'minimal-ui']");
    expect(viteConfigSource).toContain('shortcuts:');
    expect(viteConfigSource).toContain("url: '/expenses/new'");
    expect(viteConfigSource).toContain("text: 'text'");
    expect(viteConfigSource).toContain("url: 'url'");
    expect(viteConfigSource).toContain("purpose: 'maskable'");
    expect(viteConfigSource).toContain("purpose: 'any'");
  });

  it('configures VitePWA injectManifest strategy targeting src/sw.ts', () => {
    expect(viteConfigSource).toContain("strategies: 'injectManifest'");
    expect(viteConfigSource).toContain("srcDir: 'src'");
    expect(viteConfigSource).toContain("filename: 'sw.ts'");
    expect(viteConfigSource).toContain('injectManifest:');
  });

  it('configures mobile viewport cover and iOS web-app capability meta tags', () => {
    expect(indexHtmlSource).toContain('viewport-fit=cover');
    expect(indexHtmlSource).toContain('apple-mobile-web-app-capable');
    expect(indexHtmlSource).toContain('apple-mobile-web-app-status-bar-style');
    expect(indexHtmlSource).toContain('sizes="180x180" href="/apple-touch-icon.png"');
    expect(indexHtmlSource).toContain('name="format-detection" content="telephone=no"');
    expect(indexHtmlSource).toContain('mobile-web-app-capable');
  });
});
