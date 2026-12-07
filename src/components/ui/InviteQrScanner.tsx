import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Camera, Link2, X } from 'lucide-react';
import { CapacitorBarcodeScanner, CapacitorBarcodeScannerTypeHint } from '@capacitor/barcode-scanner';
import { parseInviteUrl } from '../../lib/inviteUrl';
import { ErrorMessage } from './ErrorMessage';
import { useDialogAccessibility } from '../../hooks/useDialogAccessibility';
import {
  ensureCameraPermission,
  getConfiguredInviteOrigin,
  getPublicAppOrigin,
  isNativePlatform,
  openNativeAppSettings,
} from '../../lib/platform';

interface InviteQrScannerProps {
  onScan: (token: string) => void;
  onClose: () => void;
  embedded?: boolean;
}

interface DetectedBarcode {
  rawValue: string;
}

interface BarcodeDetectorLike {
  detect: (source: HTMLVideoElement) => Promise<DetectedBarcode[]>;
}

type BarcodeDetectorConstructor = new (options: { formats: string[] }) => BarcodeDetectorLike;

function getBarcodeDetector(): BarcodeDetectorConstructor | undefined {
  return (globalThis as typeof globalThis & { BarcodeDetector?: BarcodeDetectorConstructor })
    .BarcodeDetector;
}

export function InviteQrScanner({ onScan, onClose, embedded = false }: InviteQrScannerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scannedRef = useRef(false);
  const lastInvalidValueRef = useRef<string | null>(null);
  const onCloseRef = useRef(onClose);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [cameraPermissionDenied, setCameraPermissionDenied] = useState(false);
  const [unsupportedBrowser, setUnsupportedBrowser] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [manualUrl, setManualUrl] = useState('');
  const [manualError, setManualError] = useState<string | null>(null);
  const [retryAttempt, setRetryAttempt] = useState(0);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useDialogAccessibility(!embedded, onClose, dialogRef);

  useEffect(() => {
    let disposed = false;
    let interval: ReturnType<typeof setInterval> | undefined;
    let detecting = false;

    const stopStream = (stream: MediaStream | null) => {
      stream?.getTracks().forEach((track) => track.stop());
    };
    const stopCamera = () => {
      if (interval) clearInterval(interval);
      interval = undefined;
      stopStream(streamRef.current);
      streamRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;
    };

    const start = async () => {
      setCameraError(null);
      setCameraPermissionDenied(false);
      setUnsupportedBrowser(false);
      setScanError(null);

      if (isNativePlatform()) {
        const cameraPerm = await ensureCameraPermission();
        if (disposed || scannedRef.current) return;
        if (!cameraPerm.granted) {
          setCameraPermissionDenied(cameraPerm.permanentlyDenied);
          setCameraError(
            cameraPerm.permanentlyDenied
              ? 'Camera permission is blocked. Open App Settings → Permissions → Camera to scan QR codes.'
              : 'Camera permission is needed to scan invite QR codes.'
          );
          return;
        }
        try {
          const result = await CapacitorBarcodeScanner.scanBarcode({
            hint: CapacitorBarcodeScannerTypeHint.QR_CODE,
            scanInstructions: 'Point camera at a Fall Split invite QR code',
          });
          if (disposed || scannedRef.current) return;
          const raw = result?.ScanResult?.trim();
          if (raw) {
            const token = parseInviteUrl(
              raw,
              getConfiguredInviteOrigin(),
              getPublicAppOrigin(),
              import.meta.env.PROD
            );
            scannedRef.current = true;
            setScanError(null);
            onScan(token);
          } else {
            onCloseRef.current();
          }
        } catch (err) {
          if (!disposed) {
            const msg = err instanceof Error ? err.message : String(err ?? '');
            if (/cancel|aborted|dismiss/i.test(msg)) {
              onCloseRef.current();
              return;
            }
            setCameraError(
              err instanceof Error && err.message.startsWith('This QR code')
                ? err.message
                : 'Could not scan QR code. You can retry or paste the invite link below.'
            );
          }
        }
        return;
      }

      const Detector = getBarcodeDetector();
      if (!Detector) {
        setUnsupportedBrowser(true);
        setCameraError(
          'Live camera QR scanning is not supported in this browser (such as iOS Safari or Firefox). Use your phone Camera app or paste the invite link below.'
        );
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError('Camera access is unavailable. Paste the invitation link below instead.');
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' } },
        });
        if (disposed) {
          stopStream(stream);
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (!video) {
          stopCamera();
          return;
        }
        video.srcObject = stream;
        await video.play();
        if (disposed) {
          stopCamera();
          return;
        }

        const detector = new Detector({ formats: ['qr_code'] });
        interval = setInterval(async () => {
          if (disposed || detecting || scannedRef.current || video.readyState < 2) return;
          detecting = true;
          try {
            let barcode: DetectedBarcode | undefined;
            try {
              [barcode] = await detector.detect(video);
            } catch {
              if (!disposed) {
                setCameraError('QR scanning stopped unexpectedly. Try starting the camera again.');
                stopCamera();
              }
              return;
            }
            if (!barcode || disposed || scannedRef.current) return;
            try {
              const token = parseInviteUrl(
                barcode.rawValue,
                getConfiguredInviteOrigin(),
                getPublicAppOrigin(),
                import.meta.env.PROD
              );
              scannedRef.current = true;
              setScanError(null);
              onScan(token);
            } catch (scanError) {
              if (
                scanError instanceof Error &&
                scanError.message.startsWith('This QR code') &&
                lastInvalidValueRef.current !== barcode.rawValue
              ) {
                lastInvalidValueRef.current = barcode.rawValue;
                setScanError(scanError.message);
              }
            }
          } finally {
            detecting = false;
          }
        }, 250);
      } catch {
        if (!disposed) {
          setCameraError('Camera could not be started. Check camera permission and try again.');
          stopCamera();
        }
      }
    };

    void start();
    return () => {
      disposed = true;
      stopCamera();
    };
  }, [onScan, retryAttempt]);

  const handleManualSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = manualUrl.trim();
    if (!trimmed) {
      setManualError('Paste a Fall Split invitation link.');
      return;
    }
    try {
      const token = parseInviteUrl(
        trimmed,
        getConfiguredInviteOrigin(),
        getPublicAppOrigin(),
        import.meta.env.PROD
      );
      setManualError(null);
      scannedRef.current = true;
      onScan(token);
    } catch (err) {
      setManualError(
        err instanceof Error ? err.message : 'Enter a valid Fall Split invitation link.'
      );
    }
  };

  const scannerContent = (
    <>
      {cameraError ? (
        unsupportedBrowser ? (
          <div className="rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-3.5 text-sm">
            <p className="text-secondary leading-relaxed">{cameraError}</p>
          </div>
        ) : (
          <div className="space-y-2.5">
            <ErrorMessage
              message={cameraError}
              retry={() => setRetryAttempt((attempt) => attempt + 1)}
            />
            {isNativePlatform() && cameraPermissionDenied && (
              <button
                type="button"
                onClick={() => void openNativeAppSettings()}
                className="btn-secondary w-full text-xs"
              >
                Open App Settings
              </button>
            )}
          </div>
        )
      ) : (
        <>
          <div className="overflow-hidden rounded-xl bg-black">
            <video
              ref={videoRef}
              className="aspect-square w-full object-cover"
              autoPlay
              muted
              playsInline
              aria-label="Camera view for QR scanning"
            />
          </div>
          <p className="text-muted mt-3 flex items-center justify-center gap-2 text-sm">
            <Camera size={16} aria-hidden="true" /> Point the camera at a Fall Split invite QR code.
          </p>
        </>
      )}
      {scanError && (
        <p className="mt-3 text-center text-sm text-[rgb(var(--color-negative))]" role="alert">
          {scanError}
        </p>
      )}

      <form
        onSubmit={handleManualSubmit}
        className="mt-4 space-y-2 border-t border-[rgb(var(--color-border))] pt-4"
      >
        <label
          htmlFor="manual-invite-url"
          className="text-secondary flex items-center gap-1.5 text-xs font-medium"
        >
          <Link2 size={14} aria-hidden="true" />
          Or paste invitation link
        </label>
        <div className="flex gap-2">
          <input
            id="manual-invite-url"
            type="url"
            value={manualUrl}
            onChange={(event) => {
              setManualUrl(event.target.value);
              if (manualError) setManualError(null);
            }}
            placeholder="https://fall-split.vercel.app/invite/..."
            className="input flex-1 text-sm"
          />
          <button type="submit" className="btn-primary px-4 text-sm">
            Open
          </button>
        </div>
        {manualError && (
          <p className="text-xs text-[rgb(var(--color-negative))]" role="alert">
            {manualError}
          </p>
        )}
      </form>
    </>
  );

  if (embedded) {
    return <div>{scannerContent}</div>;
  }

  const modal = (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-[60] flex items-end justify-center px-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:items-center sm:pb-0"
      role="dialog"
      aria-modal="true"
      aria-label="Scan invitation QR code"
    >
      <button
        type="button"
        className="absolute inset-0 bg-black/50 backdrop-blur-[4px]"
        onClick={onClose}
        aria-label="Close scanner"
      />
      <div className="relative z-10 max-h-[90dvh] w-full max-w-sm overflow-y-auto rounded-2xl bg-[rgb(var(--color-bg))] p-5 shadow-xl">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-primary text-base font-semibold">Scan invitation QR code</h2>
          <button onClick={onClose} className="btn-ghost p-1" aria-label="Close">
            <X size={20} />
          </button>
        </div>
        {scannerContent}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
