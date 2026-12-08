import { isAndroidNative, isUpiAppLaunchSupported } from './env';
import { launchNativeUpiPayment } from './permissions';

export interface UpiLaunchOutcome {
  launched: boolean;
  reason?: string;
}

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
    window.location.href = upiUrl;
    return true;
  }
  return false;
}

/**
 * Opens an external UPI app on Android native (checking installed UPI handlers first) or web.
 */
export async function launchUpiPaymentAsync(upiUrl: string): Promise<UpiLaunchOutcome> {
  if (!isUpiAppLaunchSupported() || !isValidSafeUpiDeepLink(upiUrl)) {
    return { launched: false, reason: 'invalid_or_unsupported' };
  }

  if (isAndroidNative()) {
    const nativeOutcome = await launchNativeUpiPayment(upiUrl);
    if (nativeOutcome.launched || nativeOutcome.reason === 'no_upi_app') {
      return nativeOutcome;
    }
  }

  if (typeof window !== 'undefined') {
    window.location.href = upiUrl;
    return { launched: true };
  }
  return { launched: false, reason: 'unavailable' };
}
