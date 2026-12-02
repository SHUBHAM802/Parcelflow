import React, { useState, useEffect, useRef, useCallback } from 'react';
import { BrowserQRCodeReader } from '@zxing/browser';
import { BarcodeFormat, DecodeHintType } from '@zxing/library';
import { apiFetch } from '../../../shared/lib/api';
import { CameraStatusSnapshot } from '../../../shared/events';
import { getCanonicalBinByCode } from '../../../shared/bins';
import { useToast } from '../../../shared/store/toastContext';
import {
  formatCameraStartupError,
  selectPreferredCameraDevice,
  stopMediaStreamTracks
} from './cameraUtils';
import {
  Camera,
  CameraOff,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Loader2,
  Scan,
  RotateCw
} from 'lucide-react';
import { Button } from '../../../shared/components/Button';

export interface ScanResultPayload {
  result: string;
  parcelId?: string;
  orderId?: string;
  productSummary?: string | null;
  bin?: { number: number; label: string; category?: string; routeCode?: string };
  dispatchState?: string;
  bridgeOnline?: boolean;
  state?: string;
  verificationStatus?: string;
  expectedDestination?: string;
  expectedCode?: string;
  scannedDestination?: string;
  scannedCode?: string;
  message: string;
}

interface BarcodeScannerProps {
  onScanResult?: (result: ScanResultPayload) => void;
  activeOrderId?: string | null;
  expectedDestination?: string | null;
  expectedCode?: string | null;
  boxPresent?: boolean;
  autoStart?: boolean;
  reportedCameraStatus?: CameraStatusSnapshot | null;
  onCameraStatusSynced?: (camera: CameraStatusSnapshot) => void;
}

const DUPLICATE_COOLDOWN_MS = 5000;
const CAMERA_STARTUP_TIMEOUT_MS = 10_000;

function createTimeoutError(): Error {
  const err = new Error('Camera stream startup timed out after 10 seconds.');
  err.name = 'TimeoutError';
  return err;
}

async function waitForVideoReadyAndPlay(
  video: HTMLVideoElement,
  stream: MediaStream,
  timeoutMs: number
): Promise<void> {
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.srcObject = stream;

  const waitReady = new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      video.removeEventListener('loadedmetadata', onReady);
      video.removeEventListener('canplay', onReady);
      video.removeEventListener('error', onVideoError);
      clearTimeout(timer);
    };
    const onReady = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onVideoError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const err = new Error('Video element failed to load camera stream.');
      err.name = 'NotReadableError';
      reject(err);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createTimeoutError());
    }, timeoutMs);

    if (video.readyState >= 1) {
      onReady();
      return;
    }
    video.addEventListener('loadedmetadata', onReady);
    video.addEventListener('canplay', onReady);
    video.addEventListener('error', onVideoError);
  });

  await waitReady;

  const playPromise = video.play();
  if (playPromise && typeof playPromise.then === 'function') {
    await Promise.race([
      playPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(createTimeoutError()), timeoutMs))
    ]);
  }
}

export const BarcodeScanner: React.FC<BarcodeScannerProps> = ({
  onScanResult,
  activeOrderId = null,
  expectedDestination = null,
  expectedCode = null,
  boxPresent = false,
  autoStart = false,
  reportedCameraStatus,
  onCameraStatusSynced
}) => {
  const { showToast } = useToast();
  const videoRef = useRef<HTMLVideoElement>(null);
  const readerRef = useRef<BrowserQRCodeReader | null>(null);
  const controlsRef = useRef<any>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const isStartingRef = useRef(false);
  const startupTokenRef = useRef(0);
  const unmountedRef = useRef(false);
  const lastScannedRef = useRef<{ payload: string; at: number }>({ payload: '', at: 0 });
  const isSubmittingRef = useRef(false);
  const lastCameraReportedRef = useRef<string>('');
  const boxPresentRef = useRef(boxPresent);

  useEffect(() => {
    boxPresentRef.current = boxPresent;
  }, [boxPresent]);

  const [isActive, setIsActive] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [lastResult, setLastResult] = useState<ScanResultPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDevice, setSelectedDevice] = useState('');
  const [manualPayload, setManualPayload] = useState('');

  const reportCameraStatus = useCallback(
    async (
      status: 'ACTIVE' | 'READY' | 'DISCONNECTED' | 'ERROR' | 'UNKNOWN',
      errMsg?: string | null,
      deviceLabel?: string | null
    ) => {
      const fingerprint = `${status}:${errMsg || ''}:${deviceLabel || ''}`;
      if (lastCameraReportedRef.current === fingerprint) return;
      lastCameraReportedRef.current = fingerprint;
      try {
        const res = await apiFetch<{ camera?: CameraStatusSnapshot }>('/operator/camera-status', {
          method: 'POST',
          body: JSON.stringify({ status, error: errMsg || null, deviceLabel: deviceLabel || null })
        });
        if (res?.camera && onCameraStatusSynced) {
          onCameraStatusSynced(res.camera);
        }
      } catch {}
    },
    [onCameraStatusSynced]
  );

  const releaseMediaResources = useCallback(() => {
    if (controlsRef.current) {
      try {
        controlsRef.current.stop();
      } catch {}
      controlsRef.current = null;
    }
    stopMediaStreamTracks(streamRef.current);
    streamRef.current = null;

    const videoEl = videoRef.current;
    if (videoEl) {
      const existingSrc = videoEl.srcObject as MediaStream | null;
      if (existingSrc) {
        stopMediaStreamTracks(existingSrc);
      }
      try {
        videoEl.pause();
      } catch {}
      videoEl.srcObject = null;
    }
  }, []);

  const refreshEnumeratedDevices = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator?.mediaDevices?.enumerateDevices) {
      const msg = 'Browser camera API is unavailable here. Open over HTTPS/localhost or use manual QR fallback.';
      setError(msg);
      reportCameraStatus('DISCONNECTED', msg);
      return [] as MediaDeviceInfo[];
    }

    try {
      const allDevices = await navigator.mediaDevices.enumerateDevices();
      const videoDevices = allDevices.filter(d => d.kind === 'videoinput');
      if (unmountedRef.current) return videoDevices;

      setDevices(videoDevices);
      if (videoDevices.length > 0) {
        setSelectedDevice(prev => {
          if (prev && videoDevices.some(d => d.deviceId === prev)) {
            return prev;
          }
          const preferred = selectPreferredCameraDevice(videoDevices);
          return preferred?.deviceId || videoDevices[0].deviceId;
        });

        const preferred = selectPreferredCameraDevice(videoDevices) || videoDevices[0];
        if (!streamRef.current) {
          setError(null);
          reportCameraStatus('READY', null, preferred.label || 'Inspection Camera');
        }
      } else {
        const msg = 'No physical camera found. Connect USB inspection camera or use manual QR fallback.';
        setSelectedDevice('');
        setError(msg);
        reportCameraStatus('DISCONNECTED', msg);
      }
      return videoDevices;
    } catch (err: any) {
      if (unmountedRef.current) return [] as MediaDeviceInfo[];
      const mapped = formatCameraStartupError(err);
      setError(mapped.message);
      reportCameraStatus(mapped.status, mapped.message);
      return [] as MediaDeviceInfo[];
    }
  }, [reportCameraStatus]);

  const stopScanning = useCallback(() => {
    startupTokenRef.current += 1;
    isStartingRef.current = false;
    setIsLoading(false);
    releaseMediaResources();
    setIsActive(false);

    if (devices.length > 0) {
      const dev = devices.find(d => d.deviceId === selectedDevice) || selectPreferredCameraDevice(devices);
      reportCameraStatus('READY', null, dev?.label || null);
    } else {
      reportCameraStatus('DISCONNECTED', 'No physical camera connected.');
    }
  }, [devices, selectedDevice, releaseMediaResources, reportCameraStatus]);

  useEffect(() => {
    unmountedRef.current = false;
    const hints = new Map();
    hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.QR_CODE]);
    hints.set(DecodeHintType.TRY_HARDER, true);
    readerRef.current = new BrowserQRCodeReader(hints);

    refreshEnumeratedDevices();

    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    const onDeviceChange = () => {
      refreshEnumeratedDevices();
    };
    mediaDevices?.addEventListener?.('devicechange', onDeviceChange);

    return () => {
      unmountedRef.current = true;
      startupTokenRef.current += 1;
      isStartingRef.current = false;
      mediaDevices?.removeEventListener?.('devicechange', onDeviceChange);
      releaseMediaResources();
    };
  }, [refreshEnumeratedDevices, releaseMediaResources]);

  const submitScan = useCallback(
    async (payload: string, source: 'browser_camera' | 'manual') => {
      if (isSubmittingRef.current) return;
      isSubmittingRef.current = true;
      const startMs = performance.now();

      try {
        const bodyPayload: Record<string, any> = {
          payload,
          source,
          decodeMs: Math.round(performance.now() - startMs)
        };
        if (activeOrderId) {
          bodyPayload.orderId = activeOrderId;
        }
        if (boxPresentRef.current) {
          bodyPayload.boxPresent = true;
        }

        const res = await apiFetch<ScanResultPayload>('/warehouse/scan', {
          method: 'POST',
          body: JSON.stringify(bodyPayload)
        });

        setLastResult(res);

        if (res.result === 'ACCEPTED') {
          showToast(
            `${res.productSummary || res.parcelId || 'Parcel'} → ${res.bin?.label || 'Destination'}`,
            res.bridgeOnline === false ? 'warning' : 'success'
          );
        } else if (res.result === 'DISPOSABLE_FALLBACK') {
          showToast(`Routed to Disposal: ${res.message}`, 'warning');
        } else if (res.result === 'DUPLICATE') {
          showToast(`Duplicate scan ignored (${res.parcelId})`, 'info');
        } else {
          showToast(`Scan ${res.result}: ${res.message}`, 'error');
        }

        onScanResult?.(res);
      } catch (err: any) {
        showToast(`Scan error: ${err.message}`, 'error');
      } finally {
        isSubmittingRef.current = false;
      }
    },
    [activeOrderId, onScanResult, showToast]
  );

  const requestStreamWithTimeout = useCallback(
    async (targetDeviceId: string, myToken: number): Promise<MediaStream> => {
      if (typeof navigator === 'undefined' || !navigator?.mediaDevices?.getUserMedia) {
        const secErr = new Error('navigator.mediaDevices.getUserMedia is unavailable.');
        secErr.name = 'SecurityError';
        throw secErr;
      }

      const openStream = async (constraints: MediaStreamConstraints): Promise<MediaStream> => {
        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => reject(createTimeoutError()), CAMERA_STARTUP_TIMEOUT_MS);
        });
        const stream = await Promise.race([
          navigator.mediaDevices.getUserMedia(constraints),
          timeoutPromise
        ]);
        if (unmountedRef.current || startupTokenRef.current !== myToken) {
          stopMediaStreamTracks(stream);
          const abortErr = new Error('Camera startup superseded or cancelled.');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        return stream;
      };

      const primaryConstraints: MediaStreamConstraints = {
        video: targetDeviceId
          ? { deviceId: { exact: targetDeviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
          : { width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      };

      try {
        return await openStream(primaryConstraints);
      } catch (err: any) {
        if (err?.name === 'OverconstrainedError' && targetDeviceId) {
          // Retry with exact deviceId only when a USB/virtual camera rejects 1280x720 ideal constraints
          return await openStream({
            video: { deviceId: { exact: targetDeviceId } },
            audio: false
          });
        }
        throw err;
      }
    },
    []
  );

  const startScanning = useCallback(
    async (overrideDeviceId?: string) => {
      if (isStartingRef.current || !readerRef.current || !videoRef.current) return;

      isStartingRef.current = true;
      const myToken = ++startupTokenRef.current;
      const targetDeviceId = overrideDeviceId !== undefined ? overrideDeviceId : selectedDevice;

      setIsLoading(true);
      setIsActive(false);
      setError(null);
      releaseMediaResources();

      try {
        const stream = await requestStreamWithTimeout(targetDeviceId, myToken);

        const videoEl = videoRef.current;
        if (!videoEl || unmountedRef.current || startupTokenRef.current !== myToken) {
          stopMediaStreamTracks(stream);
          return;
        }

        await waitForVideoReadyAndPlay(videoEl, stream, CAMERA_STARTUP_TIMEOUT_MS);

        if (unmountedRef.current || startupTokenRef.current !== myToken) {
          stopMediaStreamTracks(stream);
          return;
        }

        streamRef.current = stream;

        // Refresh device labels after permission is granted so unreadable empty labels become human-readable
        const refreshedDevices = await refreshEnumeratedDevices();
        if (unmountedRef.current || startupTokenRef.current !== myToken) {
          stopMediaStreamTracks(stream);
          return;
        }

        const controls = await readerRef.current.decodeFromStream(stream, videoEl, result => {
          if (!result) return;
          const payload = result.getText()?.trim();
          if (!payload) return;

          const now = Date.now();
          if (
            lastScannedRef.current.payload === payload &&
            now - lastScannedRef.current.at < DUPLICATE_COOLDOWN_MS
          ) {
            return;
          }

          lastScannedRef.current = { payload, at: now };
          submitScan(payload, 'browser_camera');
        });

        if (unmountedRef.current || startupTokenRef.current !== myToken) {
          try {
            controls.stop();
          } catch {}
          stopMediaStreamTracks(stream);
          return;
        }

        controlsRef.current = controls;
        setIsActive(true);

        const activeDev =
          refreshedDevices.find(d => d.deviceId === targetDeviceId) ||
          devices.find(d => d.deviceId === targetDeviceId);
        reportCameraStatus('ACTIVE', null, activeDev?.label || 'USB Inspection Camera');

        if (activeOrderId) {
          apiFetch('/operator/labels/scanning-state', {
            method: 'POST',
            body: JSON.stringify({ orderId: activeOrderId, status: 'SCANNING' })
          }).catch(() => {});
        }
      } catch (err: any) {
        releaseMediaResources();
        if (unmountedRef.current || startupTokenRef.current !== myToken) return;
        const mapped = formatCameraStartupError(err);
        setError(mapped.message);
        setIsActive(false);
        reportCameraStatus(mapped.status, mapped.message);
      } finally {
        if (!unmountedRef.current && startupTokenRef.current === myToken) {
          setIsLoading(false);
        }
        isStartingRef.current = false;
      }
    },
    [
      selectedDevice,
      devices,
      activeOrderId,
      releaseMediaResources,
      requestStreamWithTimeout,
      refreshEnumeratedDevices,
      reportCameraStatus,
      submitScan
    ]
  );

  const handleSelectDevice = useCallback(
    (nextDeviceId: string) => {
      setSelectedDevice(nextDeviceId);
      if (isActive || isStartingRef.current) {
        startupTokenRef.current += 1;
        isStartingRef.current = false;
        releaseMediaResources();
        setIsActive(false);
        setIsLoading(false);
        startScanning(nextDeviceId);
      }
    },
    [isActive, releaseMediaResources, startScanning]
  );

  useEffect(() => {
    if (autoStart && selectedDevice && !isActive && !isStartingRef.current) {
      startScanning(selectedDevice);
    }
  }, [selectedDevice, autoStart, isActive, startScanning]);

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = manualPayload.trim();
    if (!cleaned) return;
    submitScan(cleaned, 'manual');
    setManualPayload('');
  };

  // Authoritative unified camera status so Conveyor UI & Header never disagree
  const syncedStatus = isActive
    ? 'ACTIVE'
    : reportedCameraStatus?.status && reportedCameraStatus.status !== 'UNKNOWN'
    ? reportedCameraStatus.status
    : devices.length > 0
    ? 'READY'
    : 'DISCONNECTED';

  const resultBinSpec = lastResult?.bin?.label ? getCanonicalBinByCode(lastResult.bin.label) : null;

  return (
    <div className="space-y-3.5">
      {activeOrderId && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-stone-50 border border-stone-200 text-xs">
          <span className="font-mono font-semibold text-zinc-800">
            Active Order: {activeOrderId}
          </span>
          <span className="font-mono text-teal-800 bg-teal-50 border border-teal-200 px-2 py-0.5 rounded font-semibold">
            Expected: {expectedDestination || 'UNROUTABLE'}
            {expectedCode ? ` (${expectedCode})` : ''}
          </span>
        </div>
      )}

      {/* Focused Conveyor Scan Zone Viewport */}
      <div className="relative bg-zinc-950 rounded-lg overflow-hidden border border-zinc-800" style={{ minHeight: 230 }}>
        {/* Keep video mounted & non-hidden during startup so Chromium fires loadedmetadata/canplay */}
        <video
          ref={videoRef}
          className={`w-full h-auto ${isActive ? 'block' : isLoading ? 'block opacity-0' : 'hidden'}`}
          style={{ maxHeight: 300 }}
          muted
          playsInline
          autoPlay
        />

        {!isActive && !isLoading && (
          <div className="flex flex-col items-center justify-center py-12 px-4 text-center text-zinc-400 space-y-3">
            <CameraOff
              className={`w-9 h-9 ${syncedStatus === 'READY' ? 'text-teal-400' : 'text-red-400'} stroke-1`}
            />
            <div className="space-y-1">
              <p className="text-xs font-semibold text-zinc-100">
                {syncedStatus === 'READY'
                  ? 'Camera Device Available'
                  : syncedStatus === 'ERROR'
                  ? 'Camera Stream Error'
                  : 'Camera Disconnected'}
              </p>
              <p className="text-[11px] text-zinc-400 max-w-xs">
                {syncedStatus === 'READY'
                  ? 'Device detected. Click Start Camera to grant permission and activate the live QR stream.'
                  : 'Connect an inspection webcam for optical decoding, or paste a QR payload below.'}
              </p>
            </div>
            <Button
              variant={syncedStatus === 'READY' ? 'teal' : 'secondary'}
              size="sm"
              onClick={() => startScanning()}
              icon={syncedStatus === 'ERROR' ? <RotateCw className="w-3.5 h-3.5" /> : <Camera className="w-3.5 h-3.5" />}
            >
              {syncedStatus === 'READY' ? 'Start Camera' : 'Retry Camera'}
            </Button>
          </div>
        )}

        {isLoading && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-zinc-950/85 text-zinc-300 text-xs">
            <Loader2 className="w-7 h-7 text-teal-500 animate-spin" />
            <span>Starting camera stream...</span>
          </div>
        )}

        {/* Conveyor Parcel QR Scan Zone Target Box */}
        {isActive && (
          <div className="absolute inset-0 pointer-events-none flex items-center justify-center p-8">
            <div className="w-full h-full border border-teal-500/60 rounded relative">
              <div className="absolute top-0 left-0 w-5 h-5 border-t-2 border-l-2 border-teal-400" />
              <div className="absolute top-0 right-0 w-5 h-5 border-t-2 border-r-2 border-teal-400" />
              <div className="absolute bottom-0 left-0 w-5 h-5 border-b-2 border-l-2 border-teal-400" />
              <div className="absolute bottom-0 right-0 w-5 h-5 border-b-2 border-r-2 border-teal-400" />
              <span className="absolute top-2 left-2 bg-zinc-950/90 text-teal-300 text-[10px] font-mono px-2 py-0.5 rounded border border-teal-800/60">
                QR SCAN ZONE
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Camera Start / Stop & Device Picker */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          {isActive ? (
            <Button variant="secondary" size="sm" onClick={stopScanning} icon={<CameraOff className="w-3.5 h-3.5" />}>
              Stop Camera
            </Button>
          ) : (
            <Button
              variant="teal"
              size="sm"
              onClick={() => startScanning()}
              disabled={isLoading}
              icon={<Camera className="w-3.5 h-3.5" />}
            >
              {isLoading ? 'Starting...' : error ? 'Retry Camera' : 'Start Camera'}
            </Button>
          )}

          {devices.length > 0 && (
            <select
              aria-label="Select inspection camera"
              value={selectedDevice}
              onChange={e => handleSelectDevice(e.target.value)}
              disabled={isLoading}
              className="text-xs h-8 px-2 bg-white border border-stone-300 rounded-lg text-zinc-900 max-w-[260px]"
            >
              {devices.map((d, idx) => (
                <option key={d.deviceId || `cam-${idx}`} value={d.deviceId}>
                  {d.label || `Camera ${idx + 1} (${(d.deviceId || 'default').slice(0, 8)})`}
                </option>
              ))}
            </select>
          )}
        </div>

        <span className="text-[11px] font-mono text-zinc-500">5s duplicate filter</span>
      </div>

      {/* Truthful Camera Error Display */}
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-800 flex items-center justify-between gap-2">
          <div className="flex items-start gap-2">
            <XCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
            <span>{error}</span>
          </div>
          {!isLoading && !isActive && (
            <Button variant="secondary" size="sm" onClick={() => startScanning()}>
              Retry
            </Button>
          )}
        </div>
      )}

      {/* Concise Last Scan Outcome */}
      {lastResult && (
        <div
          className={`p-3 rounded-lg border text-xs ${
            lastResult.result === 'ACCEPTED'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
              : lastResult.result === 'DUPLICATE'
              ? 'bg-amber-50 border-amber-200 text-amber-950'
              : 'bg-red-50 border-red-200 text-red-950'
          }`}
        >
          <div className="flex items-center justify-between gap-2 mb-1">
            <div className="flex items-center gap-1.5 font-semibold">
              {lastResult.result === 'ACCEPTED' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              ) : lastResult.result === 'DUPLICATE' ? (
                <AlertTriangle className="w-4 h-4 text-amber-600" />
              ) : (
                <XCircle className="w-4 h-4 text-red-600" />
              )}
              <span>
                {lastResult.verificationStatus === 'VERIFIED' || lastResult.result === 'ACCEPTED'
                  ? `VERIFIED${lastResult.scannedCode ? ` (${lastResult.scannedCode})` : ''}`
                  : lastResult.verificationStatus === 'DESTINATION_MISMATCH'
                  ? 'DESTINATION MISMATCH'
                  : lastResult.result === 'DISPOSABLE_FALLBACK'
                  ? 'Disposal Route'
                  : lastResult.result}
              </span>
            </div>
            {resultBinSpec && (
              <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${resultBinSpec.color.badgeClass}`}>
                {resultBinSpec.displayName}
              </span>
            )}
          </div>
          {lastResult.productSummary && (
            <p className="font-semibold text-zinc-900">{lastResult.productSummary}</p>
          )}
          <p className="text-zinc-700 mt-0.5">{lastResult.message}</p>
        </div>
      )}

      {/* Manual QR Payload Fallback */}
      <form onSubmit={handleManualSubmit} className="flex gap-2">
        <input
          type="text"
          value={manualPayload}
          onChange={e => setManualPayload(e.target.value)}
          placeholder="Manual QR payload (PUNE, MAHARASHTRA, DELHI, or PF1....)"
          className="flex-1 min-w-0 h-8 px-3 text-xs bg-white border border-stone-300 rounded-lg font-mono text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-teal-600"
        />
        <Button type="submit" variant="secondary" size="sm" icon={<Scan className="w-3.5 h-3.5" />}>
          Submit QR
        </Button>
      </form>
    </div>
  );
};
