/**
 * On-device receipt image validation and compression.
 * Runs 100% client-side using HTML <canvas> with strict MIME/size checks.
 */

export const MAX_RECEIPT_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_RECEIPT_DIMENSION_PX = 1200;
export const RECEIPT_IMAGE_QUALITY = 0.78;

export const ALLOWED_RECEIPT_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export interface ReceiptValidationResult {
  valid: boolean;
  error?: string;
}

export interface CompressedReceiptImage {
  blob: Blob;
  contentType: string;
  extension: string;
}

/**
 * Validate a user-selected receipt file before decoding or upload.
 * Accepts only JPEG, PNG, and WebP up to 10 MB; rejects SVG and unknown types.
 */
export function validateReceiptFile(file: File): ReceiptValidationResult {
  if (!file) {
    return { valid: false, error: 'Please select a receipt image file.' };
  }

  const rawMime = (file.type || '').toLowerCase().trim();
  const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  if (!ALLOWED_RECEIPT_MIME_TYPES.has(mimeType)) {
    if (mimeType === 'image/svg+xml') {
      return {
        valid: false,
        error: 'SVG files are not allowed for security reasons. Upload a JPEG, PNG, or WebP image.',
      };
    }
    if (mimeType === 'image/heic' || mimeType === 'image/heif') {
      return {
        valid: false,
        error:
          'HEIC photos cannot be uploaded directly. Pick a JPEG/PNG photo or set iPhone Camera → Formats to Most Compatible.',
      };
    }
    return {
      valid: false,
      error: 'Unsupported file type. Only JPEG, PNG, and WebP receipt images are allowed.',
    };
  }

  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { valid: false, error: 'Receipt image file is empty.' };
  }

  if (file.size > MAX_RECEIPT_FILE_BYTES) {
    return { valid: false, error: 'Receipt image must be 10 MB or smaller.' };
  }

  return { valid: true };
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}

async function decodeReceiptImage(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => {
        if (typeof bitmap.close === 'function') {
          bitmap.close();
        }
      },
    };
  }

  if (
    typeof Image === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    throw new Error('Image decoding is not supported in this environment.');
  }

  const objectUrl = URL.createObjectURL(file);
  let loaded = false;

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Failed to decode receipt image.'));
      image.src = objectUrl;
    });
    loaded = true;
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => {
        URL.revokeObjectURL(objectUrl);
      },
    };
  } finally {
    if (!loaded) {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), type, quality);
  });
}

function computeTargetDimensions(width: number, height: number): { width: number; height: number } {
  const longestSide = Math.max(width, height);
  if (longestSide <= MAX_RECEIPT_DIMENSION_PX) {
    return { width, height };
  }
  const scale = MAX_RECEIPT_DIMENSION_PX / longestSide;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Resize and compress a receipt image on-device.
 * Caps the longest side at 1200px and exports WebP (quality 0.78) with JPEG fallback.
 */
export async function compressReceiptImage(file: File): Promise<CompressedReceiptImage> {
  const validation = validateReceiptFile(file);
  if (!validation.valid) {
    throw new Error(validation.error ?? 'Invalid receipt image.');
  }

  const decoded = await decodeReceiptImage(file);
  try {
    if (
      !Number.isFinite(decoded.width) ||
      !Number.isFinite(decoded.height) ||
      decoded.width <= 0 ||
      decoded.height <= 0
    ) {
      throw new Error('Receipt image has invalid dimensions.');
    }

    const target = computeTargetDimensions(decoded.width, decoded.height);
    const canvas = document.createElement('canvas');
    canvas.width = target.width;
    canvas.height = target.height;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Unable to initialize canvas 2D context for receipt compression.');
    }

    ctx.drawImage(decoded.source, 0, 0, target.width, target.height);

    const webpBlob = await canvasToBlob(canvas, 'image/webp', RECEIPT_IMAGE_QUALITY);
    if (webpBlob && webpBlob.type === 'image/webp') {
      return {
        blob: webpBlob,
        contentType: 'image/webp',
        extension: 'webp',
      };
    }

    const jpegBlob = await canvasToBlob(canvas, 'image/jpeg', RECEIPT_IMAGE_QUALITY);
    if (!jpegBlob) {
      throw new Error('Failed to compress receipt image.');
    }

    return {
      blob: jpegBlob,
      contentType: jpegBlob.type || 'image/jpeg',
      extension: 'jpg',
    };
  } finally {
    decoded.cleanup();
  }
}
