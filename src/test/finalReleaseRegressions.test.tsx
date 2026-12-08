import { describe, expect, it } from 'vitest';
import { ROUTES, shouldHideBottomNav } from '../app/routes';
import { isSafeRedirect, sanitizeRedirect } from '../lib/safeRedirect';

describe('Core release regression guards', () => {
  it('sanitizeRedirect trims valid paths and rejects unsafe open redirects', () => {
    expect(isSafeRedirect('/friends')).toBe(true);
    expect(sanitizeRedirect('  /friends?tab=groups  ')).toBe('/friends?tab=groups');
    expect(sanitizeRedirect('//evil.example/path', '/')).toBe('/');
    expect(sanitizeRedirect('/javascript:alert(1)', '/login')).toBe('/login');
    expect(sanitizeRedirect(null)).toBe('/');
  });

  it('hides bottom navigation only on full-screen focused creation/edit routes', () => {
    expect(shouldHideBottomNav(ROUTES.newExpense)).toBe(true);
    expect(shouldHideBottomNav(ROUTES.newGroup)).toBe(true);
    expect(shouldHideBottomNav(ROUTES.editExpense('exp-1'))).toBe(true);
    expect(shouldHideBottomNav(ROUTES.home)).toBe(false);
    expect(shouldHideBottomNav(ROUTES.friends)).toBe(false);
    expect(shouldHideBottomNav(ROUTES.groups)).toBe(false);
    expect(shouldHideBottomNav(ROUTES.profile)).toBe(false);
  });
});
