import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { isNativePlatform } from './env';

function sanitizeFilename(name: string): string {
  const trimmed = name.trim().replace(/[^a-zA-Z0-9._-]/g, '-');
  return trimmed || `fall-split-${Date.now()}.csv`;
}

export async function exportTextDocument(
  filename: string,
  content: string,
  mimeType = 'text/plain;charset=utf-8;'
): Promise<void> {
  const safeName = sanitizeFilename(filename);

  if (isNativePlatform()) {
    const written = await Filesystem.writeFile({
      path: safeName,
      data: content,
      directory: Directory.Cache,
      encoding: Encoding.UTF8,
    });
    await Share.share({
      title: safeName,
      url: written.uri,
      dialogTitle: 'Save or share export',
    });
    return;
  }

  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Exports CSV content reliably on Android, iOS, and Web browsers.
 * Native WebViews ignore `<a download>`, so files write to Cache and open the OS share sheet.
 */
export async function exportCsvDocument(filename: string, csvContent: string): Promise<void> {
  await exportTextDocument(filename, csvContent, 'text/csv;charset=utf-8;');
}

/**
 * Invokes native OS share sheet on Capacitor apps and Web Share API on web browsers.
 * Returns `false` if share sheet is unavailable so the caller can fall back to clipboard copy.
 */
export async function shareLinkOrText(params: {
  title: string;
  text: string;
  url?: string;
}): Promise<'shared' | 'cancelled' | 'unavailable'> {
  if (isNativePlatform()) {
    try {
      await Share.share({
        title: params.title,
        text: params.text,
        ...(params.url ? { url: params.url } : {}),
        dialogTitle: params.title,
      });
      return 'shared';
    } catch (error) {
      if (
        error instanceof Error &&
        /cancel|abort|dismissed/i.test(error.message)
      ) {
        return 'cancelled';
      }
      return 'unavailable';
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({
        title: params.title,
        text: params.text,
        ...(params.url ? { url: params.url } : {}),
      });
      return 'shared';
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return 'cancelled';
      }
      return 'unavailable';
    }
  }

  return 'unavailable';
}
