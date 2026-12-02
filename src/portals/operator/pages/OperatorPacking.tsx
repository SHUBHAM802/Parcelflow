import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Order, OrderItem } from '../../../types';
import { apiFetch } from '../../../shared/lib/api';
import { getSocket } from '../../../shared/lib/socket';
import { getCanonicalBinByCode } from '../../../shared/bins';
import { Button } from '../../../shared/components/Button';
import { Modal } from '../../../shared/components/Modal';
import { EmptyState } from '../../../shared/components/EmptyState';
import { StatusPill } from '../../../shared/components/StatusPill';
import { useToast } from '../../../shared/store/toastContext';
import {
  PackageCheck,
  Barcode,
  ShieldCheck,
  Trash2,
  RefreshCw,
  CheckCircle2,
  Keyboard,
  Play,
  ArrowRight,
  AlertTriangle
} from 'lucide-react';

interface OperatorPackingProps {
  selectedOrderId?: string;
  onPackingCompleted: (orderId: string) => void;
}

export const OperatorPacking: React.FC<OperatorPackingProps> = ({
  selectedOrderId,
  onPackingCompleted
}) => {
  const { showToast } = useToast();
  const scannerInputRef = useRef<HTMLInputElement>(null);

  const [orders, setOrders] = useState<Order[]>([]);
  const [activeOrderId, setActiveOrderId] = useState<string>(selectedOrderId || '');
  const [activeItems, setActiveItems] = useState<OrderItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [startingPacking, setStartingPacking] = useState(false);
  const [completingPacking, setCompletingPacking] = useState(false);

  const [verifiedCounts, setVerifiedCounts] = useState<Record<string, number>>({});
  const [manualVerifiedIds, setManualVerifiedIds] = useState<Record<string, boolean>>({});

  const [scannerCode, setScannerCode] = useState('');
  const [showManualFallback, setShowManualFallback] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [manualConfirmed, setManualConfirmed] = useState(false);

  const [weightGrams, setWeightGrams] = useState<number>(480);
  const [dimensions, setDimensions] = useState<string>('24x18x12 cm');

  const [showDisposalModal, setShowDisposalModal] = useState(false);
  const [disposalReason, setDisposalReason] = useState('Damaged packaging or item rejected at Packing Table');
  const [submittingDisposal, setSubmittingDisposal] = useState(false);

  const loadOrderDetails = useCallback(async (id: string) => {
    if (!id) {
      setActiveItems([]);
      return;
    }
    try {
      const data = await apiFetch<any>(`/orders/${id}`);
      const items: OrderItem[] = data.items || [];
      setActiveItems(items);
      const initialCounts: Record<string, number> = {};
      let computedWeight = 50;
      items.forEach((i: OrderItem) => {
        initialCounts[i.id] = 0;
        computedWeight += (i.weight_grams || 300) * (i.quantity || 1);
      });
      setVerifiedCounts(initialCounts);
      setManualVerifiedIds({});
      setWeightGrams(computedWeight > 50 ? computedWeight : 450);
    } catch (err) {
      console.error(err);
    }
  }, []);

  const fetchPackingQueue = useCallback(async () => {
    setIsLoading(true);
    try {
      const queue = await apiFetch<any>('/warehouse/queue');
      const pendingList: Order[] = [
        ...(queue.newOrders || []),
        ...(queue.picking || []),
        ...(queue.packing || [])
      ];
      setOrders(pendingList);

      const targetId =
        (selectedOrderId && pendingList.some(o => o.id === selectedOrderId) ? selectedOrderId : '') ||
        (activeOrderId && pendingList.some(o => o.id === activeOrderId) ? activeOrderId : '') ||
        (pendingList.length > 0 ? pendingList[0].id : '');

      setActiveOrderId(targetId);
      if (targetId) {
        await loadOrderDetails(targetId);
      } else {
        setActiveItems([]);
      }
    } catch (err) {
      console.error(err);
    } finally {
      setIsLoading(false);
    }
  }, [selectedOrderId, activeOrderId, loadOrderDetails]);

  useEffect(() => {
    fetchPackingQueue();
    const socket = getSocket();
    const refresh = () => {
      fetchPackingQueue();
    };
    socket.on('order:created', refresh);
    socket.on('order:status:changed', refresh);
    socket.on('warehouse:queue_updated', refresh);
    return () => {
      socket.off('order:created', refresh);
      socket.off('order:status:changed', refresh);
      socket.off('warehouse:queue_updated', refresh);
    };
  }, [fetchPackingQueue]);

  const currentOrder = orders.find(o => o.id === activeOrderId);

  const handleStartPacking = async (orderId: string) => {
    setStartingPacking(true);
    try {
      await apiFetch(`/warehouse/packing/start/${orderId}`, { method: 'POST' });
      showToast(`Started packing ${orderId}`, 'info');
      setOrders(prev => prev.map(o => (o.id === orderId ? { ...o, status: 'PACKING' } : o)));
      scannerInputRef.current?.focus();
    } catch (err: any) {
      showToast(err.message || 'Failed to start packing session', 'error');
    } finally {
      setStartingPacking(false);
    }
  };

  const normalizeScanToken = (raw: string) =>
    raw.trim().replace(/^PF-SKU-/i, '').toLowerCase();

  const verifyCodeAgainstOrder = async (rawCode: string, method: 'barcode_scanner' | 'manual_fallback') => {
    if (!currentOrder) return;
    const token = normalizeScanToken(rawCode);
    if (!token) {
      showToast('Enter or scan an item SKU/code first', 'warning');
      return;
    }

    if (currentOrder.status !== 'PACKING') {
      try {
        await apiFetch(`/warehouse/packing/start/${currentOrder.id}`, { method: 'POST' });
        setOrders(prev => prev.map(o => (o.id === currentOrder.id ? { ...o, status: 'PACKING' } : o)));
      } catch { }
    }

    const matchingItem = activeItems.find(
      item =>
        (item.sku && item.sku.toLowerCase() === token) ||
        item.product_id.toLowerCase() === token ||
        item.id.toLowerCase() === token
    );

    if (!matchingItem) {
      showToast(`Scanned code "${rawCode.trim()}" does not match any SKU in order ${currentOrder.id}`, 'error');
      return;
    }

    const currentCount = verifiedCounts[matchingItem.id] || 0;
    if (currentCount >= matchingItem.quantity) {
      showToast(`"${matchingItem.name}" is already fully verified (${currentCount}/${matchingItem.quantity})`, 'info');
      return;
    }

    const nextCount = currentCount + 1;
    setVerifiedCounts(prev => ({ ...prev, [matchingItem.id]: nextCount }));
    if (method === 'manual_fallback') {
      setManualVerifiedIds(prev => ({ ...prev, [matchingItem.id]: true }));
    }

    try {
      await apiFetch('/warehouse/packing/verify-item', {
        method: 'POST',
        body: JSON.stringify({
          orderId: currentOrder.id,
          productId: matchingItem.product_id,
          scannedCode: rawCode.trim(),
          method,
          verifiedQty: nextCount,
          requiredQty: matchingItem.quantity
        })
      });
    } catch (err: any) {
      console.error('Audit log error:', err);
    }

    showToast(
      `Verified "${matchingItem.name}" (${nextCount}/${matchingItem.quantity})${method === 'manual_fallback' ? ' [Manual Fallback]' : ''
      }`,
      'success'
    );
  };

  const handleScannerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = scannerCode;
    setScannerCode('');
    await verifyCodeAgainstOrder(code, 'barcode_scanner');
  };

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualConfirmed) {
      showToast('Confirm manual entry before submitting', 'warning');
      return;
    }
    const code = manualCode;
    setManualCode('');
    setManualConfirmed(false);
    await verifyCodeAgainstOrder(code, 'manual_fallback');
  };

  const totalRequiredQty = activeItems.reduce((sum, i) => sum + (i.quantity || 1), 0);
  const totalVerifiedQty = activeItems.reduce(
    (sum, i) => sum + Math.min(i.quantity || 1, verifiedCounts[i.id] || 0),
    0
  );
  const allItemsVerified =
    activeItems.length > 0 && activeItems.every(i => (verifiedCounts[i.id] || 0) >= (i.quantity || 1));

  const handleConfirmPacked = async () => {
    if (!allItemsVerified || !currentOrder) {
      showToast('Verify all required item quantities before sending to Label Studio', 'error');
      return;
    }
    setCompletingPacking(true);
    try {
      await apiFetch(`/warehouse/packing/complete/${currentOrder.id}`, {
        method: 'POST',
        body: JSON.stringify({ weightGrams, dimensions })
      });
      showToast(`Order ${currentOrder.id} packed — ready in Label Studio`, 'success');
      onPackingCompleted(currentOrder.id);
    } catch (err: any) {
      showToast(err.message || 'Failed to mark packed', 'error');
    } finally {
      setCompletingPacking(false);
    }
  };

  const handleConfirmDisposal = async () => {
    if (!currentOrder) return;
    setSubmittingDisposal(true);
    try {
      await apiFetch('/warehouse/disposal', {
        method: 'POST',
        body: JSON.stringify({
          orderId: currentOrder.id,
          source: 'PACKING_TABLE',
          reason: disposalReason.trim() || 'Rejected at Packing Table'
        })
      });
      showToast(`Order ${currentOrder.id} rejected to Disposal (Bin 4) — no QR generated`, 'warning');
      setShowDisposalModal(false);
      await fetchPackingQueue();
    } catch (err: any) {
      showToast(err.message || 'Failed to record disposal', 'error');
    } finally {
      setSubmittingDisposal(false);
    }
  };

  const destSpec = currentOrder ? getCanonicalBinByCode(currentOrder.destination_city) : null;

  return (
    <div className="space-y-6 pb-8">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-stone-300/70">
        <div>
          <h1 className="text-xl font-semibold text-zinc-900 tracking-tight">
            Packing &amp; Verification Workstation
          </h1>
          <p className="text-xs text-zinc-600 mt-1">
            Scan item barcodes against order manifest, verify carton weight &amp; dimensions, then release to Label Studio.
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={fetchPackingQueue}
          icon={<RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />}
        >
          Refresh Station
        </Button>
      </div>

      {orders.length === 0 && !isLoading ? (
        <div className="bg-white border border-stone-200 rounded-lg p-12">
          <EmptyState
            icon={<PackageCheck className="w-9 h-9 text-zinc-400 stroke-1" />}
            title="Packing queue is empty"
            message="No customer orders currently awaiting SKU barcode verification or carton sealing."
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Rail: Inbound Queue (4 cols) */}
          <section className="lg:col-span-4 bg-white border border-stone-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 bg-stone-50 border-b border-stone-200 flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-600">
                Inbound Queue ({orders.length})
              </h2>
              <span className="text-[11px] font-mono text-zinc-500">Select Order</span>
            </div>

            <div className="divide-y divide-stone-200 max-h-[580px] overflow-y-auto">
              {orders.map(ord => {
                const isSelected = ord.id === activeOrderId;
                const bin = getCanonicalBinByCode(ord.destination_city);
                return (
                  <button
                    type="button"
                    key={ord.id}
                    onClick={() => {
                      setActiveOrderId(ord.id);
                      loadOrderDetails(ord.id);
                    }}
                    className={`w-full text-left px-4 py-3 text-xs transition-colors cursor-pointer space-y-1.5 ${isSelected
                      ? 'bg-teal-50/70 border-l-4 border-l-teal-700'
                      : 'hover:bg-stone-50 border-l-4 border-l-transparent'
                      }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-bold text-zinc-900">{ord.id}</span>
                      {bin ? (
                        <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${bin.color.badgeClass}`}>
                          {bin.displayName}
                        </span>
                      ) : (
                        <span className="bg-red-50 text-red-700 border border-red-200 px-2 py-0.5 rounded text-[11px] font-semibold">
                          {ord.destination_city}
                        </span>
                      )}
                    </div>
                    <p className="text-zinc-800 font-medium truncate">
                      {ord.items_summary || ord.primary_item_name || `${ord.item_count || 1} item(s)`}
                    </p>
                    <div className="flex items-center justify-between text-[11px] text-zinc-500">
                      <span className="truncate">{ord.recipient_name || ord.customer_name}</span>
                      <StatusPill status={ord.status} size="sm" />
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Right Workbench: Selected Order Verification & Carton Sealing (8 cols) */}
          {currentOrder && (
            <section className="lg:col-span-8 bg-white border border-stone-200 rounded-lg overflow-hidden">
              {/* Order Header Bar */}
              <div className="px-5 py-4 bg-stone-50 border-b border-stone-200 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2.5 flex-wrap">
                    <span className="font-mono font-bold text-lg text-zinc-900">{currentOrder.id}</span>
                    <StatusPill status={currentOrder.status} />
                    {destSpec && (
                      <span className={`px-2.5 py-0.5 rounded border font-semibold text-xs ${destSpec.color.badgeClass}`}>
                        Destination: {destSpec.displayName} (Bin {destSpec.binNumber})
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-zinc-600 mt-1">
                    Recipient: <strong className="text-zinc-900">{currentOrder.recipient_name || currentOrder.customer_name}</strong>
                  </p>
                </div>

                {currentOrder.status !== 'PACKING' && (
                  <Button
                    variant="teal"
                    size="sm"
                    disabled={startingPacking}
                    onClick={() => handleStartPacking(currentOrder.id)}
                    icon={<Play className="w-3.5 h-3.5 fill-current" />}
                  >
                    {startingPacking ? 'Starting...' : 'Start Packing'}
                  </Button>
                )}
              </div>

              <div className="p-5 space-y-6">
                {/* Primary Barcode Scan Console */}
                <div className="p-4 rounded-lg border border-teal-700/30 bg-teal-50/40 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Barcode className="w-4 h-4 text-teal-800" />
                      <span className="text-xs font-semibold uppercase tracking-wider text-zinc-900">
                        Barcode Scan Input
                      </span>
                    </div>
                    <span className="text-xs font-mono font-semibold text-zinc-800 tabular-nums">
                      {totalVerifiedQty} / {totalRequiredQty} verified
                    </span>
                  </div>

                  <form onSubmit={handleScannerSubmit} className="flex flex-col sm:flex-row gap-2">
                    <input
                      ref={scannerInputRef}
                      type="text"
                      value={scannerCode}
                      onChange={e => setScannerCode(e.target.value)}
                      placeholder="Scan item SKU with USB barcode scanner (e.g. SMPS-12V-1A or prod-1)..."
                      className="flex-1 h-10 px-3 bg-white border border-stone-300 rounded-lg text-sm font-mono text-zinc-900 focus:outline-none focus:border-teal-700 focus:ring-2 focus:ring-teal-700/15"
                    />
                    <Button type="submit" variant="teal" size="md" icon={<Barcode className="w-4 h-4" />}>
                      Verify Scan
                    </Button>
                  </form>

                  <div className="flex items-center justify-between text-xs text-zinc-600">
                    <span>USB HID scanners submit automatically on Enter.</span>
                    <button
                      type="button"
                      onClick={() => setShowManualFallback(v => !v)}
                      className="text-teal-800 hover:underline font-medium inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Keyboard className="w-3.5 h-3.5" />
                      {showManualFallback ? 'Hide Manual Fallback' : 'Manual SKU Fallback'}
                    </button>
                  </div>

                  {showManualFallback && (
                    <form onSubmit={handleManualSubmit} className="mt-2 p-3.5 rounded-lg bg-amber-50 border border-amber-200 space-y-2.5 text-xs">
                      <div className="flex items-center gap-1.5 font-semibold text-amber-900">
                        <AlertTriangle className="w-4 h-4 text-amber-700" />
                        <span>Manual SKU Verification (Recorded in Audit Logs)</span>
                      </div>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <select
                          value={manualCode}
                          onChange={e => setManualCode(e.target.value)}
                          className="flex-1 h-9 px-3 bg-white border border-amber-300 rounded-lg font-mono text-xs text-zinc-900"
                        >
                          <option value="">Select ordered SKU...</option>
                          {activeItems.map(item => (
                            <option key={item.id} value={item.sku || item.product_id}>
                              {item.sku || item.product_id} — {item.name} ({verifiedCounts[item.id] || 0}/{item.quantity})
                            </option>
                          ))}
                        </select>
                        <Button type="submit" variant="secondary" size="sm" disabled={!manualCode || !manualConfirmed}>
                          Confirm Manual Entry
                        </Button>
                      </div>
                      <label className="flex items-center gap-2 text-xs text-amber-900 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={manualConfirmed}
                          onChange={e => setManualConfirmed(e.target.checked)}
                          className="rounded border-amber-400 text-amber-600"
                        />
                        <span>Confirm item physically inspected and SKU verified manually</span>
                      </label>
                    </form>
                  )}
                </div>

                {/* Ordered Items Verification Table */}
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-600">
                    Manifest Item Verification
                  </h3>
                  <div className="border border-stone-200 rounded-lg overflow-hidden">
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="bg-stone-50 border-b border-stone-200 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                            <th className="py-2.5 px-3">State</th>
                            <th className="py-2.5 px-3">SKU</th>
                            <th className="py-2.5 px-3">Item &amp; Shelf</th>
                            <th className="py-2.5 px-3 text-right">Verified</th>
                            <th className="py-2.5 px-3 text-right">Est. Weight</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-stone-100">
                          {activeItems.map(item => {
                            const count = verifiedCounts[item.id] || 0;
                            const req = item.quantity || 1;
                            const isDone = count >= req;
                            const wasManual = Boolean(manualVerifiedIds[item.id]);

                            return (
                              <tr key={item.id} className={isDone ? 'bg-emerald-50/40' : ''}>
                                <td className="py-3 px-3 whitespace-nowrap">
                                  <CheckCircle2
                                    className={`w-4 h-4 ${isDone ? 'text-emerald-600' : 'text-zinc-300'}`}
                                  />
                                </td>
                                <td className="py-3 px-3 font-mono font-semibold text-zinc-900 whitespace-nowrap">
                                  {item.sku || item.product_id}
                                </td>
                                <td className="py-3 px-3">
                                  <div className="font-medium text-zinc-900 flex items-center gap-2 flex-wrap">
                                    <span>{item.name}</span>
                                    {wasManual && (
                                      <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200 text-[10px] font-semibold">
                                        Manual
                                      </span>
                                    )}
                                  </div>
                                  {item.warehouse_rack_location && (
                                    <span className="text-[11px] font-mono text-zinc-500">
                                      Shelf: {item.warehouse_rack_location}
                                    </span>
                                  )}
                                </td>
                                <td className="py-3 px-3 text-right font-mono font-bold tabular-nums whitespace-nowrap">
                                  <span className={isDone ? 'text-emerald-700' : 'text-zinc-900'}>
                                    {count}/{req}
                                  </span>
                                </td>
                                <td className="py-3 px-3 text-right font-mono text-zinc-600 tabular-nums whitespace-nowrap">
                                  {item.weight_grams ? `${item.weight_grams * req}g` : `${300 * req}g`}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>

                {/* Carton Measurements */}
                <div className="p-4 rounded-lg bg-stone-50 border border-stone-200 grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                  <div className="space-y-1">
                    <label className="text-zinc-700 font-semibold block">Carton Gross Weight (grams)</label>
                    <input
                      type="number"
                      min={1}
                      value={weightGrams}
                      onChange={e => setWeightGrams(Number(e.target.value))}
                      className="w-full h-9 px-3 bg-white border border-stone-300 rounded-lg font-mono text-zinc-900 font-semibold tabular-nums"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-zinc-700 font-semibold block">Carton Dimensions (L×W×H)</label>
                    <input
                      type="text"
                      value={dimensions}
                      onChange={e => setDimensions(e.target.value)}
                      placeholder="e.g. 24x18x12 cm"
                      className="w-full h-9 px-3 bg-white border border-stone-300 rounded-lg font-mono text-zinc-900"
                    />
                  </div>
                </div>

                {/* Station Action Bar */}
                <div className="pt-4 border-t border-stone-200 flex flex-wrap items-center justify-between gap-3">
                  <span className="text-xs text-zinc-600">
                    {allItemsVerified ? (
                      <span className="text-emerald-700 font-semibold inline-flex items-center gap-1.5">
                        <ShieldCheck className="w-4 h-4" /> All items verified — ready to seal &amp; issue QR label
                      </span>
                    ) : (
                      'Verify every item SKU above before sealing parcel.'
                    )}
                  </span>

                  <div className="flex items-center gap-2.5 flex-wrap">
                    <Button
                      variant="secondary"
                      size="sm"
                      className="text-red-700 border-red-200 hover:bg-red-50"
                      onClick={() => setShowDisposalModal(true)}
                      icon={<Trash2 className="w-3.5 h-3.5" />}
                    >
                      Reject to Disposal
                    </Button>

                    <Button
                      variant="teal"
                      size="md"
                      disabled={!allItemsVerified || completingPacking || !destSpec}
                      onClick={handleConfirmPacked}
                      icon={<ArrowRight className="w-4 h-4" />}
                    >
                      {completingPacking ? 'Completing...' : 'Seal & Open Label Studio'}
                    </Button>
                  </div>
                </div>
              </div>
            </section>
          )}
        </div>
      )}

      {/* Disposal Rejection Modal */}
      <Modal
        isOpen={showDisposalModal}
        onClose={() => setShowDisposalModal(false)}
        title={`Reject Order ${currentOrder?.id || ''} to Disposal (Bin 4)`}
        subtitle="Rejected or damaged parcels bypass QR generation and route directly to Disposal."
        footer={
          <>
            <Button variant="secondary" size="sm" onClick={() => setShowDisposalModal(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={submittingDisposal}
              onClick={handleConfirmDisposal}
              icon={<Trash2 className="w-3.5 h-3.5" />}
            >
              {submittingDisposal ? 'Recording...' : 'Confirm Disposal'}
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-xs">
          <p className="text-zinc-600">
            This marks the order <strong>DISPOSED</strong>, records an entry in Audit Logs and System Alerts, and blocks QR label creation.
          </p>
          <div className="space-y-1">
            <label className="font-semibold text-zinc-800 block">Rejection Reason *</label>
            <input
              type="text"
              value={disposalReason}
              onChange={e => setDisposalReason(e.target.value)}
              className="w-full h-9 px-3 bg-white border border-stone-300 rounded-lg text-zinc-900"
            />
          </div>
        </div>
      </Modal>
    </div>
  );
};
