import React from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { ParcelProgressReport, ParcelProgressStep } from '../../../types';
import { formatDateTime } from '../../../shared/lib/formatters';
import { CheckCircle2, AlertTriangle, Clock, QrCode, ArrowRight, Boxes } from 'lucide-react';

interface LiveParcelChecklistProps {
  progress: ParcelProgressReport | null;
  title?: string;
  compact?: boolean;
  onOpenConveyor?: () => void;
}

const STATUS_BADGE: Record<
  ParcelProgressStep['status'],
  { label: string; badgeClass: string; dotClass: string; textClass: string }
> = {
  verified: {
    label: 'VERIFIED',
    badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    dotClass: 'bg-emerald-600 text-white',
    textClass: 'text-zinc-900'
  },
  processing: {
    label: 'IN PROGRESS',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    dotClass: 'bg-amber-100 text-amber-800 ring-2 ring-amber-300 animate-pulse',
    textClass: 'text-amber-800'
  },
  fault: {
    label: 'REJECTED / FAULT',
    badgeClass: 'bg-red-50 text-red-800 border-red-200',
    dotClass: 'bg-red-600 text-white',
    textClass: 'text-red-800'
  },
  pending: {
    label: 'PENDING',
    badgeClass: 'bg-stone-100 text-zinc-500 border-stone-200',
    dotClass: 'bg-zinc-100 text-zinc-400 border border-zinc-200',
    textClass: 'text-zinc-500'
  }
};

export const LiveParcelChecklist: React.FC<LiveParcelChecklistProps> = ({
  progress,
  title = 'Live 2-IR Pipeline Checklist',
  compact = false,
  onOpenConveyor
}) => {
  const hasRecord = Boolean(
    progress && (progress.orderId || progress.parcelId || progress.isDisposal)
  );

  return (
    <section className="bg-white border border-stone-200 rounded-lg overflow-hidden">
      <div className="px-4 py-3 border-b border-stone-200 flex flex-wrap items-center justify-between gap-2 bg-stone-50">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-700">
            {title}
          </h3>
          <p className="text-[11px] text-zinc-500">
            Order → Packing → QR → IR Sensor 1 → Camera Verify → IR Sensor 2 → Arm → Bin
          </p>
        </div>

        <div className="flex items-center gap-2">
          {progress?.binLabel && hasRecord && (
            <span
              className={`px-2 py-0.5 rounded border text-[11px] font-semibold font-mono ${
                progress.isDisposal
                  ? 'bg-red-50 text-red-800 border-red-200'
                  : 'bg-teal-50 text-teal-800 border-teal-200'
              }`}
            >
              {progress.binNumber ? `BIN ${progress.binNumber} · ` : ''}
              {progress.binLabel}
            </span>
          )}
          {onOpenConveyor && (
            <button
              type="button"
              onClick={onOpenConveyor}
              className="text-xs font-medium text-teal-700 hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              Conveyor <ArrowRight className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {!hasRecord || !progress ? (
        <div className="py-8 px-4 text-center text-xs text-zinc-500">
          <Boxes className="w-7 h-7 text-zinc-300 mx-auto mb-2 stroke-1" />
          No active order or conveyor parcel tracked yet. Confirm an order or place a parcel before IR Sensor 1.
        </div>
      ) : (
        <div className="p-4 space-y-4">
          {/* Unidentified / Disposal Alert Banner */}
          {progress.isDisposal && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg flex items-start gap-2.5 text-xs text-red-800">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="font-bold uppercase tracking-wide">
                  UNIDENTIFIED PARCEL / QR NOT FOUND &bull; DISPOSAL BIN 4 (REJECTED)
                </div>
                <div className="text-[11px] text-red-700 mt-0.5">
                  {progress.disposalReason || 'Box failed optical QR verification and was isolated to Disposal Bin 4.'}
                </div>
              </div>
            </div>
          )}

          {/* Active Parcel & Scanned QR Payload Panel */}
          <div className="flex flex-col sm:flex-row items-start sm:items-center gap-4 p-3 rounded-lg bg-stone-50 border border-stone-200">
            <div className="shrink-0 bg-white border border-stone-200 rounded p-2 flex items-center justify-center">
              {progress.qrPayload ? (
                <QRCodeSVG value={progress.qrPayload} size={compact ? 72 : 84} level="M" />
              ) : (
                <div className="w-[72px] h-[72px] flex flex-col items-center justify-center text-center text-[10px] font-mono text-zinc-400">
                  <QrCode className="w-5 h-5 mb-1 text-zinc-300" />
                  {progress.isDisposal ? 'NO QR' : 'PENDING'}
                </div>
              )}
            </div>

            <div className="flex-1 min-w-0 space-y-1.5 text-xs w-full">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-mono font-bold text-zinc-900 truncate">
                  {progress.orderId || progress.parcelId || 'Unidentified Carton'}
                  {progress.parcelId && progress.orderId ? ` · ${progress.parcelId}` : ''}
                </div>
                <span
                  className={`px-2 py-0.5 rounded border text-[10px] font-mono font-bold ${
                    progress.isDisposal
                      ? 'bg-red-50 text-red-800 border-red-200'
                      : progress.qrVerified
                      ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                      : 'bg-amber-50 text-amber-800 border-amber-200'
                  }`}
                >
                  {progress.isDisposal
                    ? 'DISPOSED (BIN 4)'
                    : progress.qrVerified
                    ? 'QR VERIFIED'
                    : 'AWAITING VERIFICATION'}
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[11px]">
                <div>
                  <span className="text-zinc-400 block uppercase text-[10px]">Product / SKU</span>
                  <span className="font-medium text-zinc-800 truncate block">
                    {progress.productSummary || 'Standard Parcel'}
                  </span>
                  {progress.sku && (
                    <span className="font-mono text-[10px] text-zinc-500">{progress.sku}</span>
                  )}
                </div>
                <div>
                  <span className="text-zinc-400 block uppercase text-[10px]">Destination</span>
                  <span className="font-medium text-zinc-800">
                    {progress.destination || progress.binLabel}
                  </span>
                </div>
                <div className="col-span-2 sm:col-span-1">
                  <span className="text-zinc-400 block uppercase text-[10px]">QR Payload</span>
                  <span className="font-mono text-[10px] text-zinc-600 truncate block" title={progress.qrPayload || ''}>
                    {progress.qrPayload || 'Not generated'}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* 8-Step Real Event Checklist */}
          <div className={compact ? 'grid grid-cols-1 md:grid-cols-2 gap-2.5' : 'space-y-2.5'}>
            {progress.steps.map((step, idx) => {
              const tone = STATUS_BADGE[step.status] || STATUS_BADGE.pending;
              return (
                <div
                  key={step.key}
                  className="flex items-start gap-2.5 p-2.5 rounded-lg border border-stone-200/80 bg-white text-xs"
                >
                  <div
                    className={`w-5 h-5 rounded-full flex items-center justify-center font-mono text-[10px] font-bold shrink-0 mt-0.5 ${tone.dotClass}`}
                  >
                    {step.status === 'verified' ? (
                      <CheckCircle2 className="w-3.5 h-3.5" />
                    ) : step.status === 'fault' ? (
                      '!'
                    ) : (
                      idx + 1
                    )}
                  </div>

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className={`font-semibold truncate ${tone.textClass}`}>
                        {step.label}
                      </span>
                      <span className={`px-1.5 py-0.5 rounded border text-[9px] font-mono font-bold shrink-0 ${tone.badgeClass}`}>
                        {tone.label}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1 text-[10px] font-mono text-zinc-500">
                      <span>src: {step.source}</span>
                      {step.result && <span>res: {step.result}</span>}
                      {step.parcelId && <span>id: {step.parcelId}</span>}
                      <span className="inline-flex items-center gap-1">
                        <Clock className="w-2.5 h-2.5" />
                        {step.timestamp ? formatDateTime(step.timestamp) : '—'}
                      </span>
                    </div>

                    {step.detail && (
                      <div className="text-[11px] text-zinc-600 mt-0.5 truncate" title={step.detail}>
                        {step.detail}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
};
