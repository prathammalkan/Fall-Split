import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Camera, Link2, ShieldAlert } from 'lucide-react';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { parseInviteUrl } from '../../lib/inviteUrl';
import {
  ensureCameraPermission,
  getConfiguredInviteOrigin,
  getPublicAppOrigin,
  isNativePlatform,
  openNativeAppSettings,
} from '../../lib/platform';

interface DetectedBarcode {
  rawValue?: string;
}

interface BarcodeDetectorInstance {
  detect(source: HTMLVideoElement): Promise<DetectedBarcode[]>;
}

interface BarcodeDetectorConstructor {
  new (options?: { formats?: string[] }): BarcodeDetectorInstance;
}

function getBarcodeDetector(): BarcodeDetectorConstructor | null {
  if (typeof window === 'undefined') return null;
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorConstructor })
    .BarcodeDetector;
  return typeof ctor === 'function' ? ctor : null;
}

function stopStream(stream: MediaStream | null) {
  stream?.getTracks().forEach((track) => track.stop());
}

export interface InviteQrScannerProps {
  onScan: (token: string) => void;
  onClose: () => void;
  embedded?: boolean;
}

/**
 * Scans Fall Split invite QR codes via native MLKit, browser BarcodeDetector, or manual URL paste.
 */
export function InviteQrScanner({ onScan, onClose, embedded = false }: InviteQrScannerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scannedRef = useRef(false);
  const lastInvalidRef = useRef<string | null>(null);

  const [cameraError, setCameraError] = useState<string | null>(null);
  const [unsupportedBrowser, setUnsupportedBrowser] = useState(false);
  const [cameraDenied, setCameraDenied] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [manualUrl, setManualUrl] = useState('');
  const [manualError, setManualError] = useState<string | null>(null);
  const [retryAttempt, setRetryAttempt] = useState(0);

  useEffect(() => {
    let disposed = false;
    let interval: ReturnType<typeof setInterval> | null = null;
    let detecting = false;

    const stopCamera = () => {
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
      stopStream(streamRef.current);
      streamRef.current = null;
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    };

    const start = async () => {
      setCameraError(null);
      setUnsupportedBrowser(false);
      setCameraDenied(false);
      setScanError(null);

      if (isNativePlatform()) {
        try {
          const perm = await ensureCameraPermission();
          if (disposed) return;
          if (!perm.granted) {
            setCameraDenied(Boolean(perm.permanentlyDenied));
            setCameraError(
              'Camera permission is required to scan QR codes. Enable Camera in Settings or paste the link below.'
            );
            return;
          }

          const {
            CapacitorBarcodeScanner,
            CapacitorBarcodeScannerCameraDirection,
            CapacitorBarcodeScannerTypeHint,
          } = await import('@capacitor/barcode-scanner');

          const result = await CapacitorBarcodeScanner.scanBarcode({
            hint: CapacitorBarcodeScannerTypeHint.QR_CODE,
            scanInstructions: 'Point camera at a Fall Split invite QR code',
            cameraDirection: CapacitorBarcodeScannerCameraDirection.BACK,
          });
          if (disposed) return;

          const rawValue = result?.ScanResult ?? '';
          if (!rawValue) {
            setCameraError('No QR code detected. Try again or paste the link below.');
            return;
          }

          const token = parseInviteUrl(
            rawValue,
            getConfiguredInviteOrigin(),
            getPublicAppOrigin(),
            import.meta.env.PROD
          );
          scannedRef.current = true;
          onScan(token);
        } catch (err) {
          if (disposed) return;
          const msg = err instanceof Error ? err.message : '';
          if (/cancel/i.test(msg)) {
            setCameraError('Scan cancelled. Tap Retry or paste the invitation link below.');
          } else if (msg.includes('invitation')) {
            setCameraError(msg);
          } else {
            setCameraError('Could not scan QR code. Retry or paste the invitation link below.');
          }
        }
        return;
      }

      const Detector = getBarcodeDetector();
      if (!Detector) {
        setUnsupportedBrowser(true);
        setCameraError(
          'Live camera QR scanning is not supported in this browser. Open your phone camera app or paste the invite link below.'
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
                setCameraError('QR scanning stopped unexpectedly. Try again.');
                stopCamera();
              }
              return;
            }
            if (!barcode?.rawValue || disposed || scannedRef.current) return;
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
            } catch (err) {
              if (lastInvalidRef.current !== barcode.rawValue) {
                lastInvalidRef.current = barcode.rawValue;
                setScanError(
                  err instanceof Error ? err.message : 'Not a valid Fall Split invitation QR code.'
                );
              }
            }
          } finally {
            detecting = false;
          }
        }, 250);
      } catch {
        if (!disposed) {
          setCameraDenied(true);
          setCameraError(
            'Camera could not start. Check browser camera permissions or paste the link.'
          );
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

  const content = (
    <div className="space-y-4">
      {cameraError ? (
        unsupportedBrowser ? (
          <div className="rounded-2xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-tertiary)/0.45)] p-3.5 text-sm">
            <p className="text-secondary leading-relaxed">{cameraError}</p>
          </div>
        ) : (
          <div className="space-y-2.5">
            <ErrorMessage message={cameraError} retry={() => setRetryAttempt((c) => c + 1)} />
            {isNativePlatform() && cameraDenied && (
              <button
                type="button"
                onClick={() => void openNativeAppSettings()}
                className="btn-secondary w-full text-xs"
              >
                <ShieldAlert size={14} aria-hidden="true" />
                Open App Settings
              </button>
            )}
          </div>
        )
      ) : (
        <div>
          <div className="overflow-hidden rounded-2xl bg-black">
            <video
              ref={videoRef}
              className="aspect-square w-full object-cover"
              autoPlay
              muted
              playsInline
              aria-label="Camera view for QR scanning"
            />
          </div>
          <p className="text-muted mt-3 flex items-center justify-center gap-2 text-xs">
            <Camera size={14} aria-hidden="true" /> Point the camera at a Fall Split invite QR code.
          </p>
        </div>
      )}

      {scanError && (
        <p className="text-center text-xs text-[rgb(var(--color-negative))]" role="alert">
          {scanError}
        </p>
      )}

      <form
        onSubmit={handleManualSubmit}
        className="space-y-2 border-t border-[rgb(var(--color-border))] pt-4"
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
    </div>
  );

  if (embedded) return content;

  return (
    <SheetDialog onClose={onClose} title="Scan invite QR">
      {content}
    </SheetDialog>
  );
}
