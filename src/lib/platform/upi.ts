import { isUpiAppLaunchSupported } from './env';

/**
 * Validates that a string is a clean NPCI UPI deep link before launching external Android Intents.
 */
export function isValidSafeUpiDeepLink(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'upi:' || parsed.hostname !== 'pay') {
      return false;
    }
    const pa = parsed.searchParams.get('pa');
    const cu = parsed.searchParams.get('cu');
    if (!pa || !pa.includes('@')) return false;
    if (cu && cu !== 'INR') return false;
    return true;
  } catch {
    return false;
  }
}

export function launchUpiPayment(upiUrl: string): boolean {
  if (!isUpiAppLaunchSupported() || !isValidSafeUpiDeepLink(upiUrl)) {
    return false;
  }

  if (typeof window !== 'undefined') {
    // On Android Capacitor, MainActivity's WebViewClient intercepts `upi://`
    // and launches Intent.ACTION_VIEW cleanly instead of navigating WebView.
    window.location.href = upiUrl;
    return true;
  }
  return false;
}
