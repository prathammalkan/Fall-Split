import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_RECEIPT_FILE_BYTES,
  RECEIPT_IMAGE_QUALITY,
  compressReceiptImage,
  validateReceiptFile,
} from './receiptImage';

function makeFile(name: string, type: string, sizeBytes: number): File {
  const content = new Uint8Array(Math.min(sizeBytes, 16));
  const file = new File([content], name, { type });
  Object.defineProperty(file, 'size', { value: sizeBytes });
  return file;
}

describe('receiptImage', () => {
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  const originalImage = globalThis.Image;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.createImageBitmap = originalCreateImageBitmap;
    globalThis.Image = originalImage;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  describe('validateReceiptFile', () => {
    it('accepts jpeg, png, and webp files up to 10 MB', () => {
      expect(validateReceiptFile(makeFile('r.jpg', 'image/jpeg', 1024))).toEqual({ valid: true });
      expect(validateReceiptFile(makeFile('r2.jpg', 'image/jpg', 1024))).toEqual({ valid: true });
      expect(validateReceiptFile(makeFile('r.png', 'image/png', 2048))).toEqual({ valid: true });
      expect(validateReceiptFile(makeFile('r.webp', 'image/webp', MAX_RECEIPT_FILE_BYTES))).toEqual(
        { valid: true }
      );
    });

    it('rejects HEIC files with actionable iPhone Camera format guidance', () => {
      const result = validateReceiptFile(makeFile('photo.heic', 'image/heic', 2048));
      expect(result.valid).toBe(false);
      expect(result.error).toMatch(/HEIC/i);
      expect(result.error).toMatch(/Most Compatible/i);
    });

    it('rejects SVG files for security', () => {
      const result = validateReceiptFile(makeFile('xss.svg', 'image/svg+xml', 512));
      expect(result.valid).toBe(false);
      expect(result.error).toMatch(/svg/i);
    });

    it('rejects unknown and unsupported mime types', () => {
      expect(validateReceiptFile(makeFile('doc.pdf', 'application/pdf', 1024)).valid).toBe(false);
      expect(validateReceiptFile(makeFile('anim.gif', 'image/gif', 1024)).valid).toBe(false);
      expect(validateReceiptFile(makeFile('unknown.bin', '', 1024)).valid).toBe(false);
    });

    it('rejects empty files and files exceeding 10 MB', () => {
      expect(validateReceiptFile(makeFile('empty.jpg', 'image/jpeg', 0)).valid).toBe(false);
      const oversized = validateReceiptFile(
        makeFile('huge.png', 'image/png', MAX_RECEIPT_FILE_BYTES + 1)
      );
      expect(oversized.valid).toBe(false);
      expect(oversized.error).toMatch(/10 MB/i);
    });
  });

  describe('compressReceiptImage', () => {
    it('throws immediately for invalid files such as SVG', async () => {
      await expect(compressReceiptImage(makeFile('bad.svg', 'image/svg+xml', 500))).rejects.toThrow(
        /svg/i
      );
    });

    it('resizes oversized landscape image to max 1200px and exports WebP at quality 0.78', async () => {
      const closeSpy = vi.fn();
      globalThis.createImageBitmap = vi.fn().mockResolvedValue({
        width: 2400,
        height: 1200,
        close: closeSpy,
      });

      const drawImage = vi.fn();
      const toBlob = vi.fn((cb: BlobCallback, type?: string, quality?: number) => {
        expect(type).toBe('image/webp');
        expect(quality).toBe(RECEIPT_IMAGE_QUALITY);
        cb(new Blob(['webp-data'], { type: 'image/webp' }));
      });

      const mockCanvas = {
        width: 0,
        height: 0,
        getContext: vi.fn().mockReturnValue({ drawImage }),
        toBlob,
      } as unknown as HTMLCanvasElement;

      const createElementSpy = vi.spyOn(document, 'createElement').mockReturnValue(mockCanvas);

      const result = await compressReceiptImage(makeFile('receipt.jpg', 'image/jpeg', 50_000));

      expect(createElementSpy).toHaveBeenCalledWith('canvas');
      expect(mockCanvas.width).toBe(1200);
      expect(mockCanvas.height).toBe(600);
      expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 1200, 600);
      expect(result.contentType).toBe('image/webp');
      expect(result.extension).toBe('webp');
      expect(closeSpy).toHaveBeenCalledOnce();
    });

    it('preserves dimensions <= 1200px and falls back to JPEG when WebP is unsupported', async () => {
      globalThis.createImageBitmap = vi.fn().mockResolvedValue({
        width: 800,
        height: 600,
        close: vi.fn(),
      });

      const toBlob = vi.fn((cb: BlobCallback, type?: string) => {
        if (type === 'image/webp') {
          // Browsers without WebP encoding often return PNG
          cb(new Blob(['png-fallback'], { type: 'image/png' }));
          return;
        }
        cb(new Blob(['jpeg-data'], { type: 'image/jpeg' }));
      });

      const mockCanvas = {
        width: 0,
        height: 0,
        getContext: vi.fn().mockReturnValue({ drawImage: vi.fn() }),
        toBlob,
      } as unknown as HTMLCanvasElement;

      vi.spyOn(document, 'createElement').mockReturnValue(mockCanvas);

      const result = await compressReceiptImage(makeFile('small.png', 'image/png', 10_000));

      expect(mockCanvas.width).toBe(800);
      expect(mockCanvas.height).toBe(600);
      expect(toBlob).toHaveBeenNthCalledWith(1, expect.any(Function), 'image/webp', 0.78);
      expect(toBlob).toHaveBeenNthCalledWith(2, expect.any(Function), 'image/jpeg', 0.78);
      expect(result.contentType).toBe('image/jpeg');
      expect(result.extension).toBe('jpg');
    });

    it('falls back to Image + URL.createObjectURL and revokes object URL in finally', async () => {
      // Simulate environment without createImageBitmap
      // @ts-expect-error testing missing createImageBitmap fallback
      globalThis.createImageBitmap = undefined;

      const createUrlSpy = vi.fn().mockReturnValue('blob:receipt-1');
      const revokeUrlSpy = vi.fn();
      URL.createObjectURL = createUrlSpy;
      URL.revokeObjectURL = revokeUrlSpy;

      class MockImage {
        naturalWidth = 1000;
        naturalHeight = 2000;
        width = 1000;
        height = 2000;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_value: string) {
          queueMicrotask(() => this.onload?.());
        }
      }
      globalThis.Image = MockImage as unknown as typeof Image;

      const mockCanvas = {
        width: 0,
        height: 0,
        getContext: vi.fn().mockReturnValue({ drawImage: vi.fn() }),
        toBlob: vi.fn((cb: BlobCallback) => cb(new Blob(['ok'], { type: 'image/webp' }))),
      } as unknown as HTMLCanvasElement;

      vi.spyOn(document, 'createElement').mockReturnValue(mockCanvas);

      const result = await compressReceiptImage(makeFile('tall.webp', 'image/webp', 8_000));

      expect(mockCanvas.width).toBe(600);
      expect(mockCanvas.height).toBe(1200);
      expect(result.extension).toBe('webp');
      expect(createUrlSpy).toHaveBeenCalledOnce();
      expect(revokeUrlSpy).toHaveBeenCalledWith('blob:receipt-1');
    });

    it('revokes object URL even when image decoding or canvas drawing fails', async () => {
      // @ts-expect-error testing missing createImageBitmap fallback
      globalThis.createImageBitmap = undefined;

      URL.createObjectURL = vi.fn().mockReturnValue('blob:broken-receipt');
      const revokeUrlSpy = vi.fn();
      URL.revokeObjectURL = revokeUrlSpy;

      class FailingImage {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_value: string) {
          queueMicrotask(() => this.onerror?.());
        }
      }
      globalThis.Image = FailingImage as unknown as typeof Image;

      await expect(
        compressReceiptImage(makeFile('broken.jpg', 'image/jpeg', 1024))
      ).rejects.toThrow(/decode/i);

      expect(revokeUrlSpy).toHaveBeenCalledWith('blob:broken-receipt');
    });
  });
});
