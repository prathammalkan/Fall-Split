export const ROUTES = {
  home: '/',
  friends: '/friends',
  friendDetail: (userId: string) => `/friends/${userId}`,
  groups: '/groups',
  newGroup: '/groups/new',
  groupDetail: (groupId: string) => `/groups/${groupId}`,
  newExpense: '/expenses/new',
  expenseDetail: (expenseId: string) => `/expenses/${expenseId}`,
  editExpense: (expenseId: string) => `/expenses/${expenseId}/edit`,
  activity: '/activity',
  notifications: '/notifications',
  profile: '/profile',
  invite: (token: string) => `/invite/${token}`,
  login: '/login',
  register: '/register',
  forgotPassword: '/forgot-password',
  resetPassword: '/reset-password',
  verifyEmail: '/verify-email',
  authCallback: '/auth/callback',
  privacy: '/privacy',
  terms: '/terms',
  support: '/support',
} as const;

export function shouldHideBottomNav(pathname: string): boolean {
  return (
    pathname === ROUTES.newExpense ||
    pathname === ROUTES.newGroup ||
    /^\/expenses\/[^/]+\/edit\/?$/.test(pathname)
  );
}
