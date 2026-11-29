import React, { useState, useEffect, useRef } from 'react';
import {
  MachineState,
  Order,
  OrderHardwareState,
  OrderItem,
  TrashLog
} from '../../../types';
import { apiFetch } from '../../../shared/lib/api';
import { getSocket } from '../../../shared/lib/socket';
import { buildOrderQrPayload, resolveDestinationBin } from '../../../shared/lib/sortingPipeline';
import { Button } from '../../../shared/components/Button';
import { EmptyState } from '../../../shared/components/EmptyState';
import { QrCodeGraphic } from '../../../shared/components/QrCodeGraphic';
import { useToast } from '../../../shared/store/toastContext';
import {
  ScanLine,
  CheckCircle2,
  MapPin,
  QrCode,
  Camera,
  Bot,
  Trash2,
  Radio,
  AlertTriangle,
  Printer,
  RefreshCw,
  ShieldCheck,
  XCircle
} from 'lucide-react';

interface OperatorPickingProps {
  selectedOrderId?: string;
  machineState?: MachineState;
  onPickingCompleted: (orderId: string) => void;
}

interface PickingTaskEntry {
  order: Order;
  items: OrderItem[];
  hardware: OrderHardwareState | null;
  qrPayload: string;
  targetBin: string;
}

export const OperatorPicking: React.FC<OperatorPickingProps> = ({
  selectedOrderId,
  machineState,
  onPickingCompleted
}) => {
  const { showToast } = useToast();
  const [activeTasks, setActiveTasks] = useState<PickingTaskEntry[]>([]);
  const [focusedOrderId, setFocusedOrderId] = useState<string>(selectedOrderId || '');
  const [isLoading, setIsLoading] = useState(true);
  const [isBusyAction, setIsBusyAction] = useState(false);

  // Camera & QR side state
  const [manualQrInput, setManualQrInput] = useState('');
  const [trashCount, setTrashCount] = useState<number>(machineState?.trashCount || 0);
  const [trashLogs, setTrashLogs] = useState<TrashLog[]>([]);
  const [lastTrashEvent, setLastTrashEvent] = useState<{ orderId?: string | null; reason?: string } | null>(null);
  const [webcamActive, setWebcamActive] = useState(false);
  const [webcamError, setWebcamError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fetchTrashData = async () => {
    try {
      const res = await apiFetch<{ trashCount: number; logs: TrashLog[] }>('/hardware/trash');
      setTrashCount(res.trashCount || 0);
      setTrashLogs(res.logs || []);
    } catch {
      // ignore if unauthenticated temporarily
    }
  };

  const fetchTasks = async () => {
    setIsLoading(true);
    try {
      const queue = await apiFetch<any>('/warehouse/queue');
      // Include new orders, picking, packing, ready, and live conveyor/detected/sorting orders so picking screen tracks the full pipeline live
      const candidateOrders: any[] = [
        ...(queue.newOrders || []),
        ...(queue.picking || []),
        ...(queue.packing || []),
        ...(queue.ready || []),
        ...(queue.conveyor || []).filter((o: Order) => o.status !== 'SORTED')
      ];

      // Sort newest orders first (and keep live belt orders near the top) so status transitions don't jump the card to the bottom
      candidateOrders.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));

      const tasksWithItems: PickingTaskEntry[] = candidateOrders.map((ord) => {
        const items: OrderItem[] = ord.items || [];
        const hardware: OrderHardwareState | null = ord.hardware || null;
        const targetBin = ord.assigned_bin || resolveDestinationBin(ord.destination_city);
        const qrPayload =
          hardware?.qr_code_data ||
          ord.qr_code_data ||
          buildOrderQrPayload({
            orderId: ord.id,
            itemName: items[0]?.name || ord.primary_item_name || ord.primary_product_name || '12V 1A SMPS',
            destinationCity: ord.destination_city,
            binLabel: targetBin
          });
        return { order: ord, items, hardware, qrPayload, targetBin };
      });

      setActiveTasks(tasksWithItems);
      setFocusedOrderId((prev) => {
        if (selectedOrderId && tasksWithItems.some((t) => t.order.id === selectedOrderId)) {
          return selectedOrderId;
        }
        if (prev && tasksWithItems.some((t) => t.order.id === prev)) {
          return prev;
        }
        return tasksWithItems[0]?.order.id || '';
      });
    } catch (err) {
      console.error(err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchTasks();
    fetchTrashData();

    const socket = getSocket();
    const scheduleRefresh = () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => {
        fetchTasks();
        fetchTrashData();
      }, 150);
    };

    const onTrash = (payload: any) => {
      setLastTrashEvent({ orderId: payload?.orderId, reason: payload?.reason || 'NO_QR_CODE' });
      scheduleRefresh();
    };

    const onQrVerified = () => {
      setLastTrashEvent(null);
      scheduleRefresh();
    };

    socket.on('order:created', scheduleRefresh);
    socket.on('order:status_changed', scheduleRefresh);
    socket.on('order:status:changed', scheduleRefresh);
    socket.on('hardware:pipeline_updated', scheduleRefresh);
    socket.on('hardware:ir1_detected', scheduleRefresh);
    socket.on('hardware:qr_verified', onQrVerified);
    socket.on('hardware:ir3_detected', scheduleRefresh);
    socket.on('hardware:trash_detected', onTrash);
    socket.on('sorting:completed', scheduleRefresh);

    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      socket.off('order:created', scheduleRefresh);
      socket.off('order:status_changed', scheduleRefresh);
      socket.off('order:status:changed', scheduleRefresh);
      socket.off('hardware:pipeline_updated', scheduleRefresh);
      socket.off('hardware:ir1_detected', scheduleRefresh);
      socket.off('hardware:qr_verified', onQrVerified);
      socket.off('hardware:ir3_detected', scheduleRefresh);
      socket.off('hardware:trash_detected', onTrash);
      socket.off('sorting:completed', scheduleRefresh);
    };
  }, [selectedOrderId]);

  // Optional browser webcam scanner (uses BarcodeDetector if available)
  useEffect(() => {
    if (!webcamActive) {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      return;
    }

    let cancelled = false;
    let scanTimer: ReturnType<typeof setInterval> | null = null;

    navigator.mediaDevices
      ?.getUserMedia({ video: { facingMode: 'environment' } })
      .then((stream) => {
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }

        const BarcodeDetectorCtor = (window as any).BarcodeDetector;
        if (BarcodeDetectorCtor) {
          const detector = new BarcodeDetectorCtor({ formats: ['qr_code'] });
          scanTimer = setInterval(async () => {
            if (!videoRef.current || videoRef.current.readyState < 2) return;
            try {
              const codes = await detector.detect(videoRef.current);
              if (codes.length > 0 && codes[0].rawValue) {
                setWebcamActive(false);
                await handleCameraScan(codes[0].rawValue);
              }
            } catch {
              // ignore frame errors
            }
          }, 500);
        }
      })
      .catch((err) => {
        setWebcamError(err.message || 'Camera access denied or unavailable.');
        setWebcamActive(false);
      });

    return () => {
      cancelled = true;
      if (scanTimer) clearInterval(scanTimer);
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, [webcamActive]);

  const focusedTask = activeTasks.find((t) => t.order.id === focusedOrderId) || activeTasks[0] || null;

  const handleStartPicking = async (orderId: string) => {
    try {
      await apiFetch(`/warehouse/orders/${orderId}/start-picking`, { method: 'POST' });
      showToast(`Picking started for ${orderId}`, 'info');
      setFocusedOrderId(orderId);
      fetchTasks();
    } catch (err: any) {
      showToast(err.message || 'Error starting pick', 'error');
    }
  };

  const handleMarkPicked = async (orderId: string) => {
    try {
      await apiFetch(`/warehouse/orders/${orderId}/picked`, { method: 'POST' });
      showToast(`Order ${orderId} picked! Moving to Packing Bay.`, 'success');
      onPickingCompleted(orderId);
      fetchTasks();
    } catch (err: any) {
      showToast(err.message || 'Error marking picked', 'error');
    }
  };

  const handleTriggerIr1 = async (orderId: string) => {
    setIsBusyAction(true);
    try {
      await apiFetch('/hardware/ir1', {
        method: 'POST',
        body: JSON.stringify({ orderId, detected: true })
      });
      showToast(`IR Sensor 1 Detected: ${orderId} dispatched & patched!`, 'success');
      await fetchTasks();
    } catch (err: any) {
      showToast(err.message || 'IR1 trigger failed', 'error');
    } finally {
      setIsBusyAction(false);
    }
  };

  const handleCameraScan = async (qrValue: string, orderId?: string) => {
    setIsBusyAction(true);
    try {
      const res = await apiFetch<any>('/hardware/camera/scan', {
        method: 'POST',
        body: JSON.stringify({ qrData: qrValue, orderId })
      });
      if (res.trashed) {
        setLastTrashEvent({ orderId: res.orderId, reason: res.reason || 'NO_QR_CODE' });
      } else {
        setLastTrashEvent(null);
        showToast(`Camera Verified QR for ${res.orderId}! Target: ${res.assignedBin}`, 'success');
      }
      setManualQrInput('');
      await fetchTasks();
      await fetchTrashData();
    } catch (err: any) {
      showToast(err.message || 'Camera scan failed', 'error');
    } finally {
      setIsBusyAction(false);
    }
  };

  const handleTriggerIr3AndSort = async (orderId: string) => {
    setIsBusyAction(true);
    try {
      const res = await apiFetch<any>('/hardware/ir3', {
        method: 'POST',
        body: JSON.stringify({ orderId, detected: true, autoSort: true })
      });
      showToast(`IR3 Scanned & Robo Arm sorted ${orderId} -> ${res.assignedBin}!`, 'success');
      await fetchTasks();
    } catch (err: any) {
      showToast(err.message || 'IR3 / Robo sort failed', 'error');
    } finally {
      setIsBusyAction(false);
    }
  };

  const hw = focusedTask?.hardware;
  const ir1Done = Boolean(hw?.ir1_detected);
  const qrDone = Boolean(hw?.qr_verified);
  const isTrashed = Boolean(hw?.is_trashed) || machineState?.cameraStatus === 'NO_QR_ALERT' || Boolean(lastTrashEvent);
  const ir3Done = Boolean(hw?.ir3_detected);
  const roboDone = Boolean(hw?.robo_sorted);

  return (
    <div className="space-y-6 pb-16">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-zinc-200/80">
        <div>
          <h1 className="text-2xl font-bold text-zinc-900 tracking-tight">
            Floor Picking &amp; QR Verification Station
          </h1>
          <p className="text-xs text-zinc-500 mt-1">
            Live customer orders sync automatically with generated QR codes, IR Sensor 1 &amp; 3 telemetry, and Camera QR verification.
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-red-50 border border-red-200 text-red-800 text-xs font-semibold">
            <Trash2 className="w-3.5 h-3.5 text-red-600" />
            <span>Trash Products (No-QR):</span>
            <span className="font-mono font-bold text-red-700" data-testid="trash-count">
              {trashCount}
            </span>
          </div>

          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              fetchTasks();
              fetchTrashData();
            }}
            icon={<RefreshCw className="w-3.5 h-3.5" />}
          >
            Refresh
          </Button>
        </div>
      </div>

      {/* Main 2-column layout: Left = Picking Orders + Generated QR; Right = Live Camera + Verified QR + Checklist */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* LEFT COLUMN (7 cols): Picking Orders & Generated QR Codes */}
        <div className="lg:col-span-7 space-y-5">
          {isLoading && activeTasks.length === 0 ? (
            <div className="bg-white border border-zinc-200/80 rounded-2xl p-10 text-center text-xs text-zinc-500">
              Loading live picking queue...
            </div>
          ) : activeTasks.length === 0 ? (
            <div className="bg-white border border-zinc-200/80 rounded-2xl p-12">
              <EmptyState
                icon={<ScanLine className="w-10 h-10 text-zinc-400 stroke-1" />}
                title="All picking tasks completed"
                message="New customer orders will appear here automatically with their generated QR codes."
              />
            </div>
          ) : (
            activeTasks.map(({ order, items, hardware, qrPayload, targetBin }) => {
              const isFocused = focusedTask?.order.id === order.id;
              const isPickingNow = order.status === 'PICKING' || order.status === 'CONFIRMED';

              return (
                <div
                  key={order.id}
                  onClick={() => setFocusedOrderId(order.id)}
                  data-testid={`picking-order-${order.id}`}
                  className={`bg-white border rounded-2xl p-5 shadow-xs space-y-4 transition-all cursor-pointer ${
                    isFocused
                      ? 'border-teal-600 ring-2 ring-teal-100'
                      : 'border-zinc-200/80 hover:border-zinc-300'
                  }`}
                >
                  {/* Order Top Bar */}
                  <div className="flex items-center justify-between gap-2 pb-3 border-b border-zinc-100 text-xs">
                    <div className="flex items-center gap-2 flex-wrap min-w-0">
                      <span className="font-mono font-bold text-sm text-zinc-900 shrink-0">{order.id}</span>
                      <span className="px-2 py-0.5 rounded font-semibold bg-teal-50 text-teal-800 border border-teal-200 shrink-0">
                        {order.status === 'CONFIRMED' ? 'PICKING READY' : order.status}
                      </span>
                      <span className="text-zinc-500 shrink-0">
                        Dest: <strong className="text-zinc-900">{order.destination_city}</strong>
                      </span>
                      <span className="px-2 py-0.5 rounded bg-zinc-900 text-teal-300 font-mono font-bold shrink-0">
                        {targetBin}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                      {order.status === 'CONFIRMED' && (
                        <Button
                          variant="teal"
                          size="sm"
                          onClick={() => handleStartPicking(order.id)}
                          icon={<ScanLine className="w-3.5 h-3.5" />}
                        >
                          Begin Pick
                        </Button>
                      )}
                      {order.status === 'PICKING' && (
                        <Button
                          variant="teal"
                          size="sm"
                          onClick={() => handleMarkPicked(order.id)}
                          icon={<CheckCircle2 className="w-3.5 h-3.5" />}
                        >
                          Mark Picked
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={isBusyAction}
                        onClick={() => handleTriggerIr1(order.id)}
                        icon={<Radio className="w-3.5 h-3.5 text-teal-600" />}
                      >
                        Send to Belt (IR1)
                      </Button>
                    </div>
                  </div>

                  {/* Items + Generated QR Code Side-by-Side */}
                  <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-center">
                    {/* Items List (7 cols) */}
                    <div className="md:col-span-7 space-y-2.5">
                      <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                        <span>{isPickingNow ? 'Picking Active Item(s)' : 'Order Contents'}</span>
                        <span>Customer: {order.customer_name || 'Customer'}</span>
                      </div>

                      {items.map((item) => (
                        <div
                          key={item.id}
                          className="p-3.5 rounded-xl border border-zinc-200 bg-zinc-50/70 flex items-start gap-3"
                        >
                          <img
                            src={item.image_url}
                            alt={item.name}
                            referrerPolicy="no-referrer"
                            onError={(e) => {
                              (e.currentTarget as HTMLImageElement).src =
                                "data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23f4f4f5'/%3E%3Ctext x='50' y='54' text-anchor='middle' font-family='monospace' font-size='12' fill='%2371717a'%3EITEM%3C/text%3E%3C/svg%3E";
                            }}
                            className="w-14 h-14 rounded-lg object-cover bg-zinc-100 shrink-0 border border-zinc-200/60"
                          />
                          <div className="flex-1 min-w-0 space-y-1">
                            <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-teal-900 text-teal-100 font-mono font-bold text-[10px]">
                              <MapPin className="w-3 h-3 text-teal-400" />
                              <span>RACK: {item.warehouse_rack_location || 'A-01'}</span>
                            </div>
                            <h4 className="text-sm font-bold text-zinc-900 truncate">{item.name}</h4>
                            <div className="flex items-center gap-3 text-xs text-zinc-600">
                              <span>
                                Qty: <strong className="text-zinc-900 font-mono">{item.quantity}</strong>
                              </span>
                              <span>Weight: {item.weight_grams || 350}g</span>
                            </div>
                          </div>
                        </div>
                      ))}

                      {/* Mini hardware status strip on card */}
                      <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px]">
                        <span
                          className={`px-2 py-0.5 rounded border font-medium ${
                            hardware?.ir1_detected
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-zinc-100 text-zinc-500 border-zinc-200'
                          }`}
                        >
                          {hardware?.ir1_detected ? '✓ IR1 Sensed' : '○ IR1 Waiting'}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded border font-medium ${
                            hardware?.qr_verified
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-zinc-100 text-zinc-500 border-zinc-200'
                          }`}
                        >
                          {hardware?.qr_verified ? '✓ QR Perfect' : '○ QR Pending'}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded border font-medium ${
                            hardware?.ir3_detected
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-zinc-100 text-zinc-500 border-zinc-200'
                          }`}
                        >
                          {hardware?.ir3_detected ? '✓ IR3 & Robo Sorted' : '○ IR3 Waiting'}
                        </span>
                      </div>
                    </div>

                    {/* Generated Scannable QR Code (5 cols) */}
                    <div
                      className="md:col-span-5 p-3.5 rounded-xl bg-zinc-50 border border-zinc-200 flex flex-col items-center justify-center text-center space-y-2"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-teal-800">
                        <QrCode className="w-3.5 h-3.5 text-teal-600" />
                        <span>Generated Item QR</span>
                      </div>
                      <QrCodeGraphic value={qrPayload} size={120} />
                      <code
                        title={qrPayload}
                        className="text-[10px] font-mono bg-white border border-zinc-200 px-2 py-1 rounded text-zinc-700 whitespace-nowrap overflow-x-auto block w-full"
                      >
                        {qrPayload}
                      </code>
                      <button
                        type="button"
                        onClick={() => window.print()}
                        className="text-[11px] text-teal-700 hover:text-teal-900 font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <Printer className="w-3 h-3" />
                        <span>Print QR Sticker</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* RIGHT SIDEBAR (5 cols): Live Camera Feed + Side Verified QR + 4-Step Checklist + Trash Counter */}
        <div className="lg:col-span-5 space-y-3.5 lg:sticky lg:top-20">
          {/* 1. Live Camera QR Scanner Screen */}
          <div className="bg-zinc-950 text-zinc-100 rounded-2xl border border-zinc-800 overflow-hidden shadow-lg">
            <div className="px-4 py-2.5 bg-zinc-900 border-b border-zinc-800 flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-red-500 animate-ping" />
                <Camera className="w-4 h-4 text-teal-400" />
                <span className="font-mono font-bold text-zinc-100">CAMERA QR SCANNER</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setWebcamError(null);
                  setWebcamActive((v) => !v);
                }}
                className="px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-[11px] font-medium text-teal-300 border border-zinc-700 cursor-pointer"
              >
                {webcamActive ? 'Stop Webcam' : 'Enable Webcam'}
              </button>
            </div>

            <div className="p-3 space-y-2.5">
              {/* Camera Viewport */}
              <div className="relative h-28 rounded-xl bg-zinc-900 border border-zinc-800 flex flex-col items-center justify-center overflow-hidden">
                {webcamActive ? (
                  <video
                    ref={videoRef}
                    autoPlay
                    playsInline
                    muted
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="text-center px-4 space-y-1">
                    {machineState?.cameraStatus === 'VERIFIED' || qrDone ? (
                      <>
                        <CheckCircle2 className="w-7 h-7 text-emerald-400 mx-auto" />
                        <p className="text-xs font-mono font-bold text-emerald-400">
                          QR SCANNED &amp; VERIFIED
                        </p>
                        <p className="text-[11px] font-mono text-zinc-300 truncate max-w-[300px]">
                          {hw?.scanned_qr_text || machineState?.lastScannedQr || focusedTask?.qrPayload}
                        </p>
                      </>
                    ) : isTrashed ? (
                      <>
                        <XCircle className="w-7 h-7 text-red-400 mx-auto" />
                        <p className="text-xs font-mono font-bold text-red-400">
                          NO QR DETECTED — EMPTY BOX TO TRASH
                        </p>
                        <p className="text-[11px] text-zinc-400">
                          Counted as Trash Product &amp; routed to BOX D
                        </p>
                      </>
                    ) : (
                      <>
                        <ScanLine className="w-7 h-7 text-teal-400 mx-auto animate-pulse" />
                        <p className="text-xs font-mono text-zinc-300">
                          ESP32-CAM READY ({machineState?.cameraFps || 30} FPS)
                        </p>
                        <p className="text-[11px] text-zinc-500">
                          Waiting for box QR scan at Camera Station...
                        </p>
                      </>
                    )}
                  </div>
                )}

                {/* Corner reticles */}
                <div className="pointer-events-none absolute inset-2.5 border border-teal-500/20 rounded-lg" />
              </div>

              {webcamError && (
                <p className="text-[11px] text-amber-400">{webcamError}</p>
              )}

              {/* Manual QR Input (for hardware/USB barcode scanner or manual test) */}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleCameraScan(manualQrInput, focusedTask?.order.id);
                }}
                className="flex gap-2"
              >
                <input
                  type="text"
                  value={manualQrInput}
                  onChange={(e) => setManualQrInput(e.target.value)}
                  placeholder="Scan or paste QR payload (leave empty for No-QR)"
                  aria-label="QR Scanner Input"
                  className="flex-1 h-8 px-3 rounded-lg bg-zinc-900 border border-zinc-700 text-xs font-mono text-white placeholder-zinc-500 focus:outline-none focus:border-teal-500"
                />
                <Button type="submit" variant="teal" size="sm" disabled={isBusyAction}>
                  Scan
                </Button>
              </form>
            </div>
          </div>

          {/* 2. Verified QR Code Side Display (shown when Camera verifies QR) */}
          <div
            data-testid="side-verified-qr-card"
            className={`rounded-2xl border p-3.5 shadow-xs transition-all ${
              isTrashed && !qrDone
                ? 'bg-red-50 border-red-200'
                : qrDone
                ? 'bg-emerald-50 border-emerald-300'
                : 'bg-white border-zinc-200/80'
            }`}
          >
            <div className="flex items-center justify-between pb-2 border-b border-black/5 mb-2.5">
              <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-700 flex items-center gap-1.5">
                <ShieldCheck className={`w-4 h-4 ${qrDone ? 'text-emerald-600' : isTrashed ? 'text-red-600' : 'text-zinc-400'}`} />
                <span>Side QR Verification</span>
              </h3>
              {qrDone ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-600 text-white text-[11px] font-bold">
                  <CheckCircle2 className="w-3 h-3" /> QR Code Perfect
                </span>
              ) : isTrashed ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-red-600 text-white text-[11px] font-bold">
                  <AlertTriangle className="w-3 h-3" /> No QR — Trash
                </span>
              ) : (
                <span className="text-[11px] text-zinc-400 font-medium">Awaiting Camera</span>
              )}
            </div>

            {qrDone && focusedTask ? (
              <div className="flex items-center gap-3.5">
                <QrCodeGraphic value={hw?.scanned_qr_text || focusedTask.qrPayload} size={76} />
                <div className="text-xs space-y-0.5 min-w-0">
                  <p className="font-bold text-emerald-950 font-mono">{focusedTask.order.id}</p>
                  <p className="text-emerald-800 font-semibold truncate">
                    {focusedTask.items[0]?.name || focusedTask.order.primary_item_name || '12V 1A SMPS'}
                  </p>
                  <p className="text-emerald-700">
                    Bin Assigned: <strong className="font-mono">{focusedTask.targetBin}</strong>
                  </p>
                  <p className="text-[11px] text-emerald-700 font-medium">
                    ✓ Verified by Camera — Ready for IR Sensor 3 &amp; Robo Arm
                  </p>
                </div>
              </div>
            ) : isTrashed ? (
              <div className="text-xs text-red-800 space-y-0.5">
                <p className="font-bold">
                  Empty / Unlabeled Box Detected{lastTrashEvent?.orderId ? ` (${lastTrashEvent.orderId})` : ''}
                </p>
                <p>No QR code found. Counted in Trash Products (BOX D) and cancelled automatically.</p>
              </div>
            ) : (
              <p className="text-xs text-zinc-500">
                Once the camera scans and verifies the parcel QR code, the verified QR badge and green checkmark appear here.
              </p>
            )}
          </div>

          {/* 3. Real-Time Sensor & Robot Checklist */}
          <div className="bg-white border border-zinc-200/80 rounded-2xl p-4 shadow-xs space-y-3">
            <div className="flex items-center justify-between pb-2 border-b border-zinc-100">
              <div>
                <h3 className="text-sm font-bold text-zinc-900">Hardware Verification Checklist</h3>
                <p className="text-[11px] text-zinc-500">
                  Active Order:{' '}
                  <span className="font-mono font-bold text-zinc-800">
                    {focusedTask?.order.id || 'None'}
                  </span>
                </p>
              </div>
              <span className="text-[11px] font-mono text-teal-700 font-bold">ESP32 LIVE</span>
            </div>

            <div className="space-y-2 text-xs">
              <div
                data-testid="checklist-ir1"
                className={`p-2.5 rounded-xl border flex items-start gap-2.5 ${
                  ir1Done ? 'bg-emerald-50/70 border-emerald-200' : 'bg-zinc-50 border-zinc-200'
                }`}
              >
                <CheckCircle2
                  className={`w-4 h-4 mt-0.5 shrink-0 ${ir1Done ? 'text-emerald-600' : 'text-zinc-300'}`}
                />
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-zinc-900">1. IR Sensor 1 Detected</p>
                  <p className="text-[11px] text-zinc-500 truncate">
                    {ir1Done
                      ? `Order dispatched & patched (${hw?.ir1_at || 'Verified'})`
                      : 'Waiting for parcel to pass IR Sensor 1'}
                  </p>
                </div>
              </div>

              <div
                data-testid="checklist-qr"
                className={`p-2.5 rounded-xl border flex items-start gap-2.5 ${
                  isTrashed && !qrDone
                    ? 'bg-red-50 border-red-200'
                    : qrDone
                    ? 'bg-emerald-50/70 border-emerald-200'
                    : 'bg-zinc-50 border-zinc-200'
                }`}
              >
                {isTrashed && !qrDone ? (
                  <XCircle className="w-4 h-4 mt-0.5 shrink-0 text-red-600" />
                ) : (
                  <CheckCircle2
                    className={`w-4 h-4 mt-0.5 shrink-0 ${qrDone ? 'text-emerald-600' : 'text-zinc-300'}`}
                  />
                )}
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-zinc-900">2. Camera QR Code Verification</p>
                  <p className="text-[11px] text-zinc-500 truncate">
                    {isTrashed && !qrDone
                      ? 'No QR detected — routed to Trash (BOX D) & Cancelled'
                      : qrDone
                      ? `QR Code Perfect (${focusedTask?.targetBin})`
                      : 'Waiting for camera QR scan (empty box goes to Trash)'}
                  </p>
                </div>
              </div>

              <div
                data-testid="checklist-ir3"
                className={`p-2.5 rounded-xl border flex items-start gap-2.5 ${
                  ir3Done ? 'bg-emerald-50/70 border-emerald-200' : 'bg-zinc-50 border-zinc-200'
                }`}
              >
                <CheckCircle2
                  className={`w-4 h-4 mt-0.5 shrink-0 ${ir3Done ? 'text-emerald-600' : 'text-zinc-300'}`}
                />
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-zinc-900">3. IR Sensor 3 Scanned</p>
                  <p className="text-[11px] text-zinc-500 truncate">
                    {ir3Done
                      ? `Order dispatched to Pick Zone (${hw?.ir3_at || 'Verified'})`
                      : 'Waiting for IR Sensor 3 before Robo Arm pickup'}
                  </p>
                </div>
              </div>

              <div
                data-testid="checklist-robo"
                className={`p-2.5 rounded-xl border flex items-start gap-2.5 ${
                  roboDone ? 'bg-emerald-50/70 border-emerald-200' : 'bg-zinc-50 border-zinc-200'
                }`}
              >
                <Bot
                  className={`w-4 h-4 mt-0.5 shrink-0 ${roboDone ? 'text-emerald-600' : 'text-zinc-300'}`}
                />
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-zinc-900">4. Robo Arm Pick &amp; Place Sort</p>
                  <p className="text-[11px] text-zinc-500 truncate">
                    {roboDone
                      ? `Sorted into ${focusedTask?.targetBin} (${hw?.robo_at || 'Done'})`
                      : 'Robo Arm awaits IR Sensor 3 trigger'}
                  </p>
                </div>
              </div>
            </div>

            {/* Hardware Step Simulator Controls */}
            <div className="pt-3 border-t border-zinc-100 space-y-2">
              <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400 block">
                Simulate ESP32 / Camera Inputs (For Testing Without Hardware)
              </span>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!focusedTask || isBusyAction}
                  onClick={() => focusedTask && handleTriggerIr1(focusedTask.order.id)}
                  icon={<Radio className="w-3.5 h-3.5 text-teal-600" />}
                >
                  1. Trigger IR1
                </Button>

                <Button
                  variant="teal"
                  size="sm"
                  disabled={!focusedTask || isBusyAction}
                  onClick={() => focusedTask && handleCameraScan(focusedTask.qrPayload, focusedTask.order.id)}
                  icon={<QrCode className="w-3.5 h-3.5" />}
                >
                  2. Scan Valid QR
                </Button>

                <Button
                  variant="danger"
                  size="sm"
                  disabled={isBusyAction}
                  onClick={() => handleCameraScan('NO_QR', focusedTask?.order.id)}
                  icon={<Trash2 className="w-3.5 h-3.5" />}
                >
                  2b. No-QR / Trash
                </Button>

                <Button
                  variant="teal"
                  size="sm"
                  disabled={!focusedTask || isBusyAction}
                  onClick={() => focusedTask && handleTriggerIr3AndSort(focusedTask.order.id)}
                  icon={<Bot className="w-3.5 h-3.5" />}
                >
                  3. IR3 &amp; Robo Sort
                </Button>
              </div>
            </div>
          </div>

          {/* 4. Recent Trash Products Log */}
          {trashLogs.length > 0 && (
            <div className="bg-white border border-red-200 rounded-2xl p-4 shadow-xs space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-bold text-red-900 flex items-center gap-1.5">
                  <Trash2 className="w-3.5 h-3.5 text-red-600" />
                  Recent Empty / No-QR Trash Boxes
                </span>
                <span className="font-mono font-bold text-red-700">{trashCount} total</span>
              </div>
              <div className="space-y-1.5 max-h-32 overflow-y-auto text-[11px]">
                {trashLogs.slice(0, 4).map((t) => (
                  <div
                    key={t.id}
                    className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-red-50/70 border border-red-100 text-red-900"
                  >
                    <span className="font-mono">
                      {t.order_id || 'UNLABELED BOX'} &bull; {t.reason}
                    </span>
                    <span className="font-mono font-bold">{t.assigned_bin}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
