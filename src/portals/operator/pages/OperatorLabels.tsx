import React, { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '../../../shared/lib/api';
import { getSocket } from '../../../shared/lib/socket';
import { useToast } from '../../../shared/store/toastContext';
import { FIXED_DESTINATION_QR_LABELS, DISPOSAL_BIN } from '../../../shared/bins';
import { formatDateTime } from '../../../shared/lib/formatters';
import { Button } from '../../../shared/components/Button';
import { StatusPill } from '../../../shared/components/StatusPill';
import {
  DestinationVerificationState,
  DestinationVerificationStatus,
  FixedDestinationLabelCard
} from '../../../types';
import {
  Printer,
  QrCode,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Eye,
  Trash2,
  ScanLine
} from 'lucide-react';

interface DisposalRecord {
  id: string;
  order_id: string | null;
  parcel_id: string | null;
  source: string;
  reason: string;
  created_at: string;
}

interface OperatorLabelsProps {
  onStatusUpdated?: () => void;
}

const DEFAULT_LABELS: FixedDestinationLabelCard[] = FIXED_DESTINATION_QR_LABELS.map(item => ({
  ...item,
  status: 'NOT_SCANNED',
  isExpectedForActiveOrder: false,
  verifiedAt: null,
  message: null
}));

const STATUS_DISPLAY: Record<
  DestinationVerificationStatus,
  { label: string; badgeClass: string }
> = {
  NOT_SCANNED: {
    label: 'NOT SCANNED',
    badgeClass: 'bg-stone-100 text-zinc-600 border-stone-200'
  },
  SCANNING: {
    label: 'SCANNING',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200'
  },
  VERIFIED: {
    label: 'VERIFIED',
    badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200'
  },
  DESTINATION_MISMATCH: {
    label: 'DESTINATION MISMATCH',
    badgeClass: 'bg-red-50 text-red-800 border-red-200'
  },
  SCAN_ERROR: {
    label: 'SCAN ERROR',
    badgeClass: 'bg-red-50 text-red-800 border-red-200'
  }
};

export const OperatorLabels: React.FC<OperatorLabelsProps> = ({ onStatusUpdated }) => {
  const { showToast } = useToast();
  const [verificationState, setVerificationState] = useState<DestinationVerificationState | null>(null);
  const [disposals, setDisposals] = useState<DisposalRecord[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [switchingOrder, setSwitchingOrder] = useState<boolean>(false);
  const [printPreviewLabels, setPrintPreviewLabels] = useState<FixedDestinationLabelCard[] | null>(null);

  const fetchVerification = useCallback(async (orderId?: string) => {
    setLoading(true);
    try {
      const qs = orderId ? `?orderId=${encodeURIComponent(orderId)}` : '';
      const [verifRes, dispRes] = await Promise.all([
        apiFetch<DestinationVerificationState>(`/operator/labels/verification${qs}`).catch(() => null),
        apiFetch<DisposalRecord[]>('/warehouse/disposals').catch(() => [])
      ]);
      if (verifRes && Array.isArray(verifRes.labels)) {
        setVerificationState(verifRes);
      }
      setDisposals(Array.isArray(dispRes) ? dispRes : []);
    } catch (err: any) {
      showToast(err.message || 'Failed to load Label Studio status', 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    fetchVerification();
    const socket = getSocket();

    const handleVerificationUpdate = (nextState: DestinationVerificationState) => {
      if (nextState && Array.isArray(nextState.labels)) {
        setVerificationState(nextState);
        onStatusUpdated?.();
      } else {
        fetchVerification();
      }
    };

    const handleRefresh = () => {
      fetchVerification();
    };

    socket.on('label:verification_updated', handleVerificationUpdate);
    socket.on('scan:result', handleRefresh);
    socket.on('disposal:recorded', handleRefresh);
    socket.on('order:created', handleRefresh);
    socket.on('order:status:changed', handleRefresh);

    return () => {
      socket.off('label:verification_updated', handleVerificationUpdate);
      socket.off('scan:result', handleRefresh);
      socket.off('disposal:recorded', handleRefresh);
      socket.off('order:created', handleRefresh);
      socket.off('order:status:changed', handleRefresh);
    };
  }, [fetchVerification, onStatusUpdated]);

  const handleSelectActiveOrder = async (orderId: string) => {
    if (!orderId) return;
    setSwitchingOrder(true);
    try {
      const res = await apiFetch<DestinationVerificationState & { success?: boolean }>(
        '/operator/labels/active-order',
        {
          method: 'POST',
          body: JSON.stringify({ orderId })
        }
      );
      if (res && Array.isArray(res.labels)) {
        setVerificationState(res);
      } else {
        await fetchVerification(orderId);
      }
    } catch (err: any) {
      showToast(err.message || 'Failed to switch active order', 'error');
    } finally {
      setSwitchingOrder(false);
    }
  };

  const labels = verificationState?.labels?.length ? verificationState.labels : DEFAULT_LABELS;
  const activeOrder = verificationState?.activeOrder || null;
  const candidateOrders = verificationState?.candidateOrders || [];
  const overallVerif = verificationState?.verification;
  const overallBadge = STATUS_DISPLAY[overallVerif?.status || 'NOT_SCANNED'];

  const handleOpenPrintPreview = (targets: FixedDestinationLabelCard[]) => {
    setPrintPreviewLabels(targets);
  };

  const handleTriggerPrint = () => {
    window.print();
  };

  return (
    <div className="space-y-6 pb-8">
      {/* Header */}
      <div className="no-print flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-stone-300/70">
        <div>
          <h1 className="text-xl font-semibold text-zinc-900 tracking-tight flex items-center gap-2">
            <QrCode className="w-5 h-5 text-teal-700" />
            <span>Label Studio — Fixed Destination QR Labels</span>
          </h1>
          <p className="text-xs text-zinc-600 mt-1">
            Permanent predefined destination QR labels (PUNE, MAHARASHTRA, DELHI). Disposal (Bin 4) has no QR code.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <Button
            variant="teal"
            size="sm"
            onClick={() => handleOpenPrintPreview(labels)}
            icon={<Printer className="w-3.5 h-3.5" />}
          >
            Print All Three
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => fetchVerification(activeOrder?.id)}
            icon={<RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />}
          >
            Refresh
          </Button>
        </div>
      </div>

      {/* Active Parcel / Order Verification Context Bar */}
      <section className="no-print bg-white border border-stone-200 rounded-lg p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <label htmlFor="label-studio-active-order" className="font-semibold text-zinc-700">
              Active Order / Parcel:
            </label>
            <select
              id="label-studio-active-order"
              value={activeOrder?.id || ''}
              disabled={switchingOrder || candidateOrders.length === 0}
              onChange={e => handleSelectActiveOrder(e.target.value)}
              className="h-9 px-3 bg-stone-50 border border-stone-300 rounded-lg font-mono text-xs text-zinc-900 min-w-[260px]"
            >
              {candidateOrders.length === 0 ? (
                <option value="">No active orders pending verification</option>
              ) : (
                candidateOrders.map(ord => (
                  <option key={ord.id} value={ord.id}>
                    {ord.id} &bull; {ord.destination_city} ({ord.expectedCode || 'UNROUTABLE'}) &bull; {ord.status}
                  </option>
                ))
              )}
            </select>

            {activeOrder && (
              <>
                <StatusPill status={activeOrder.status} size="sm" />
                <span className="text-zinc-600">
                  Expected:{' '}
                  <strong className="font-mono text-zinc-900">
                    {activeOrder.expectedDestination || activeOrder.destination_city}{' '}
                    {activeOrder.expectedCode ? `(${activeOrder.expectedCode})` : ''}
                  </strong>
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              Camera Verification:
            </span>
            <span className={`px-2.5 py-1 rounded border text-[11px] font-mono font-bold ${overallBadge.badgeClass}`}>
              {overallBadge.label}
            </span>
          </div>
        </div>

        {overallVerif?.status === 'DESTINATION_MISMATCH' && (
          <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-900 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            <div>
              <strong className="uppercase">Destination Mismatch:</strong>{' '}
              {overallVerif.message ||
                `Expected ${overallVerif.expectedDestination} (${overallVerif.expectedCode}), but camera scanned ${overallVerif.scannedDestination} (${overallVerif.scannedCode}). Normal sorting blocked.`}
            </div>
          </div>
        )}

        {overallVerif?.status === 'VERIFIED' && (
          <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
            <div>
              <strong className="uppercase">Verified:</strong>{' '}
              {overallVerif.message ||
                `${overallVerif.scannedDestination} (${overallVerif.scannedCode}) verified for ${activeOrder?.id}.`}
            </div>
          </div>
        )}

        {overallVerif?.status === 'SCAN_ERROR' && (
          <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-900 flex items-start gap-2">
            <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            <div>
              <strong className="uppercase">Scan Error:</strong>{' '}
              {overallVerif.message || 'Unreadable or unrecognized QR payload.'}
            </div>
          </div>
        )}
      </section>

      {/* Exactly Three Permanent Destination QR Label Cards */}
      <section className="no-print grid grid-cols-1 md:grid-cols-3 gap-5">
        {labels.map(card => {
          const badge = STATUS_DISPLAY[card.status] || STATUS_DISPLAY.NOT_SCANNED;
          return (
            <div
              key={card.payload}
              data-testid={`destination-card-${card.payload}`}
              className={`bg-white border rounded-lg overflow-hidden flex flex-col ${
                card.status === 'VERIFIED'
                  ? 'border-emerald-400 ring-1 ring-emerald-200'
                  : card.status === 'DESTINATION_MISMATCH'
                  ? 'border-red-400 ring-1 ring-red-200'
                  : card.isExpectedForActiveOrder
                  ? 'border-teal-500'
                  : 'border-stone-200'
              }`}
            >
              {/* Card Header */}
              <div className="px-4 py-3 bg-stone-50 border-b border-stone-200 flex items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-bold text-zinc-900 tracking-wide">
                      {card.payload}
                    </h2>
                    <span className="px-2 py-0.5 rounded bg-zinc-900 text-white font-mono text-[11px] font-bold">
                      {card.code}
                    </span>
                  </div>
                  <span className="text-[11px] text-zinc-500 font-mono">
                    Bin {card.binNumber} &bull; {card.isExpectedForActiveOrder ? 'Expected for Active Order' : 'Fixed Route'}
                  </span>
                </div>

                <span
                  data-testid={`status-${card.payload}`}
                  className={`px-2 py-0.5 rounded border text-[10px] font-mono font-bold ${badge.badgeClass}`}
                >
                  {badge.label}
                </span>
              </div>

              {/* Original Supplied QR PNG Preview (No distortion or cropping) */}
              <div className="p-4 flex-1 flex flex-col items-center justify-center bg-white">
                <div className="bg-white border border-stone-200 rounded p-2 flex items-center justify-center">
                  <img
                    src={card.imageUrl}
                    alt={`${card.payload} Destination QR Label`}
                    className="w-48 h-auto object-contain block"
                  />
                </div>
                <div className="mt-2 text-[11px] font-mono text-zinc-500">
                  Payload: <span className="text-zinc-800 font-semibold">{card.payload}</span>
                </div>
                {card.verifiedAt && card.status === 'VERIFIED' && (
                  <div className="mt-1 text-[10px] font-mono text-emerald-700">
                    Verified at {formatDateTime(card.verifiedAt)}
                  </div>
                )}
              </div>

              {/* Card Actions (Preview & Individual Print) */}
              <div className="px-4 py-3 bg-stone-50 border-t border-stone-200 flex items-center justify-between gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => handleOpenPrintPreview([card])}
                  icon={<Eye className="w-3.5 h-3.5" />}
                >
                  Preview
                </Button>
                <Button
                  variant="teal"
                  size="sm"
                  onClick={() => handleOpenPrintPreview([card])}
                  icon={<Printer className="w-3.5 h-3.5" />}
                >
                  Print {card.code}
                </Button>
              </div>
            </div>
          );
        })}
      </section>

      {/* Disposal Bin 4 — Strict Zero-QR Policy */}
      <section className="no-print bg-white border border-stone-200 rounded-lg overflow-hidden">
        <div className="px-4 py-3 bg-red-50/70 border-b border-red-200 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Trash2 className="w-4 h-4 text-red-700" />
            <div>
              <h2 className="text-sm font-semibold text-zinc-900">
                BIN 4 — DISPOSAL (No QR Code Permitted)
              </h2>
              <p className="text-[11px] text-zinc-600">
                Unlabelled, damaged, or rejected parcels are routed to Bin 4 Disposal. No QR label exists for Disposal.
              </p>
            </div>
          </div>
          <span className={`px-2.5 py-0.5 rounded border text-[11px] font-semibold ${DISPOSAL_BIN.color.badgeClass}`}>
            {disposals.length} Logged Disposal(s)
          </span>
        </div>

        {disposals.length > 0 && (
          <div className="divide-y divide-stone-100 text-xs">
            {disposals.slice(0, 5).map(d => (
              <div key={d.id} className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-3">
                  <span className="font-mono font-semibold text-zinc-900">
                    {d.order_id || d.parcel_id || 'Unlabelled Box'}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-red-50 text-red-800 border border-red-200 font-mono text-[10px]">
                    {d.source}
                  </span>
                  <span className="text-zinc-600">{d.reason}</span>
                </div>
                <span className="font-mono text-[11px] text-zinc-500">
                  {formatDateTime(d.created_at)}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Clean Print Preview Modal (Uses original PNG images directly) */}
      {printPreviewLabels && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg max-w-4xl w-full max-h-[90vh] flex flex-col border border-stone-300 overflow-hidden shadow-xl">
            <div className="no-print px-5 py-3.5 bg-[#141619] text-white flex items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold flex items-center gap-2">
                  <Printer className="w-4 h-4 text-teal-400" />
                  <span>
                    Print Destination QR{' '}
                    {printPreviewLabels.length === 1
                      ? `(${printPreviewLabels[0].payload} · ${printPreviewLabels[0].code})`
                      : '(All Three Destinations)'}
                  </span>
                </h3>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Uses exact original PNG label image without distortion or sidebar chrome.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Button variant="teal" size="sm" onClick={handleTriggerPrint} icon={<Printer className="w-3.5 h-3.5" />}>
                  Print Now
                </Button>
                <button
                  type="button"
                  onClick={() => setPrintPreviewLabels(null)}
                  className="px-2.5 py-1 text-xs text-zinc-300 hover:text-white rounded bg-zinc-800 border border-zinc-700 cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-6 bg-stone-100">
              <div
                id="print-sheet-content"
                className={
                  printPreviewLabels.length > 1
                    ? 'grid grid-cols-1 sm:grid-cols-3 gap-6 max-w-4xl mx-auto'
                    : 'flex justify-center'
                }
              >
                {printPreviewLabels.map(lbl => (
                  <div
                    key={lbl.payload}
                    className="bg-white p-3 rounded border border-stone-300 flex flex-col items-center"
                    style={{ pageBreakInside: 'avoid' }}
                  >
                    <img
                      src={lbl.imageUrl}
                      alt={`${lbl.payload} Printable QR Label`}
                      className="w-[260px] h-auto object-contain block"
                    />
                    <div className="mt-2 text-xs font-mono font-bold text-zinc-900">
                      {lbl.payload} &bull; CODE: {lbl.code} &bull; BIN {lbl.binNumber}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="no-print px-5 py-3 bg-white border-t border-stone-200 flex items-center justify-between text-xs text-zinc-500">
              <span className="inline-flex items-center gap-1.5">
                <ScanLine className="w-3.5 h-3.5 text-teal-700" />
                Verification status only updates after live camera scan on Conveyor &amp; Camera.
              </span>
              <Button variant="secondary" size="sm" onClick={() => setPrintPreviewLabels(null)}>
                Done
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
