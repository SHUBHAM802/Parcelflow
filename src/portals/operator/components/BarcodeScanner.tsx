import React, { useState, useEffect, useRef, useCallback } from 'react';
import { BrowserQRCodeReader } from '@zxing/browser';
import { apiFetch } from '../../../shared/lib/api';
import { CameraStatusSnapshot } from '../../../shared/events';
import { getCanonicalBinByCode } from '../../../shared/bins';
import { useToast } from '../../../shared/store/toastContext';
import {
  Camera,
  CameraOff,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Loader2,
  Scan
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

  const stopScanning = useCallback(() => {
    if (controlsRef.current) {
      try {
        controlsRef.current.stop();
      } catch {}
      controlsRef.current = null;
    }
    setIsActive(false);
    if (devices.length > 0) {
      const dev = devices.find(d => d.deviceId === selectedDevice);
      reportCameraStatus('READY', null, dev?.label || null);
    } else {
      reportCameraStatus('DISCONNECTED', 'No physical camera connected.');
    }
  }, [devices, selectedDevice, reportCameraStatus]);

  useEffect(() => {
    readerRef.current = new BrowserQRCodeReader();

    if (typeof navigator === 'undefined' || !navigator?.mediaDevices?.enumerateDevices) {
      const msg = 'Browser camera API is unavailable here. Connect camera in HTTPS/localhost browser or use manual QR fallback.';
      setError(msg);
      reportCameraStatus('DISCONNECTED', msg);
      return;
    }

    BrowserQRCodeReader.listVideoInputDevices()
      .then(devs => {
        setDevices(devs || []);
        if (devs && devs.length > 0) {
          const rear = devs.find(
            d =>
              d.label.toLowerCase().includes('usb') ||
              d.label.toLowerCase().includes('back') ||
              d.label.toLowerCase().includes('rear') ||
              d.label.toLowerCase().includes('environment')
          );
          const chosen = rear || devs[0];
          setSelectedDevice(chosen.deviceId);
          setError(null);
          reportCameraStatus('READY', null, chosen.label || 'Inspection Camera');
        } else {
          const msg = 'No physical camera found. Connect USB inspection camera or use manual QR fallback.';
          setError(msg);
          reportCameraStatus('DISCONNECTED', msg);
        }
      })
      .catch(() => {
        const msg = 'Unable to access connected camera devices.';
        setError(msg);
        reportCameraStatus('DISCONNECTED', msg);
      });

    return () => {
      if (controlsRef.current) {
        try {
          controlsRef.current.stop();
        } catch {}
        controlsRef.current = null;
      }
    };
  }, [reportCameraStatus]);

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

  const startScanning = useCallback(async () => {
    if (!readerRef.current || !videoRef.current) return;
    setIsLoading(true);
    setError(null);

    try {
      const controls = await readerRef.current.decodeFromVideoDevice(
        selectedDevice || undefined,
        videoRef.current,
        result => {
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
        }
      );

      controlsRef.current = controls;
      setIsActive(true);
      const dev = devices.find(d => d.deviceId === selectedDevice);
      reportCameraStatus('ACTIVE', null, dev?.label || 'USB Inspection Camera');
      if (activeOrderId) {
        apiFetch('/operator/labels/scanning-state', {
          method: 'POST',
          body: JSON.stringify({ orderId: activeOrderId, status: 'SCANNING' })
        }).catch(() => {});
      }
    } catch (err: any) {
      let msg = `Camera error: ${err.message || 'Unable to start stream'}`;
      let reportState: 'DISCONNECTED' | 'ERROR' = 'ERROR';
      if (err.name === 'NotAllowedError') {
        msg = 'Camera permission denied. Allow camera access in browser settings.';
      } else if (err.name === 'NotFoundError') {
        msg = 'No inspection camera connected.';
        reportState = 'DISCONNECTED';
      }
      setError(msg);
      reportCameraStatus(reportState, msg);
    } finally {
      setIsLoading(false);
    }
  }, [selectedDevice, devices, activeOrderId, reportCameraStatus, submitScan]);

  useEffect(() => {
    if (autoStart && selectedDevice && !isActive) {
      startScanning();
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
            Expected: {expectedDestination || 'UNROUTABLE'}{expectedCode ? ` (${expectedCode})` : ''}
          </span>
        </div>
      )}
      {/* Focused Conveyor Scan Zone Viewport */}
      <div className="relative bg-zinc-950 rounded-lg overflow-hidden border border-zinc-800" style={{ minHeight: 230 }}>
        <video
          ref={videoRef}
          className={`w-full h-auto ${isActive ? '' : 'hidden'}`}
          style={{ maxHeight: 300 }}
          muted
          playsInline
        />

        {!isActive && !isLoading && (
          <div className="flex flex-col items-center justify-center py-12 px-4 text-center text-zinc-400 space-y-3">
            <CameraOff
              className={`w-9 h-9 ${syncedStatus === 'READY' ? 'text-teal-400' : 'text-red-400'} stroke-1`}
            />
            <div className="space-y-1">
              <p className="text-xs font-semibold text-zinc-100">
                {syncedStatus === 'READY'
                  ? 'Inspection Camera Ready'
                  : syncedStatus === 'ERROR'
                  ? 'Inspection Camera Error'
                  : 'Camera Not Connected'}
              </p>
              <p className="text-[11px] text-zinc-400 max-w-xs">
                {syncedStatus === 'READY'
                  ? 'Start camera stream to decode parcel QR labels inside the conveyor scan zone.'
                  : 'Connect an inspection webcam for optical decoding, or paste a QR payload below.'}
              </p>
            </div>
            <Button
              variant={syncedStatus === 'READY' ? 'teal' : 'secondary'}
              size="sm"
              onClick={startScanning}
              icon={<Camera className="w-3.5 h-3.5" />}
            >
              {syncedStatus === 'READY' ? 'Start Scan Camera' : 'Retry Camera Check'}
            </Button>
          </div>
        )}

        {isLoading && (
          <div className="absolute inset-0 flex items-center justify-center bg-zinc-950/85">
            <Loader2 className="w-7 h-7 text-teal-500 animate-spin" />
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
            <Button variant="teal" size="sm" onClick={startScanning} disabled={isLoading} icon={<Camera className="w-3.5 h-3.5" />}>
              {isLoading ? 'Starting...' : 'Start Camera'}
            </Button>
          )}

          {devices.length > 1 && (
            <select
              value={selectedDevice}
              onChange={e => {
                setSelectedDevice(e.target.value);
                if (isActive) {
                  stopScanning();
                  setTimeout(startScanning, 200);
                }
              }}
              className="text-xs h-8 px-2 bg-white border border-stone-300 rounded-lg text-zinc-900"
            >
              {devices.map(d => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || `Camera ${d.deviceId.slice(0, 8)}`}
                </option>
              ))}
            </select>
          )}
        </div>

        <span className="text-[11px] font-mono text-zinc-500">5s duplicate filter</span>
      </div>

      {/* Truthful Camera Error Display */}
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-800 flex items-start gap-2">
          <XCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
          <span>{error}</span>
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
          placeholder="Manual QR payload (PF1....)"
          className="flex-1 min-w-0 h-8 px-3 text-xs bg-white border border-stone-300 rounded-lg font-mono text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-teal-600"
        />
        <Button type="submit" variant="secondary" size="sm" icon={<Scan className="w-3.5 h-3.5" />}>
          Submit QR
        </Button>
      </form>
    </div>
  );
};
