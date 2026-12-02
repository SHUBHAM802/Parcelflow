import React, { useState, useEffect, useCallback } from 'react';
import { MachineState, OperatorDashboardSummary, ParcelProgressReport, WarehouseQueue } from '../../../types';
import { PipelineSnapshot } from '../../../shared/events';
import { CANONICAL_BINS, getCanonicalBinByCode } from '../../../shared/bins';
import { apiFetch } from '../../../shared/lib/api';
import { getSocket } from '../../../shared/lib/socket';
import { Button } from '../../../shared/components/Button';
import { StatusPill } from '../../../shared/components/StatusPill';
import { LiveParcelChecklist } from '../components/LiveParcelChecklist';
import { formatDateTime } from '../../../shared/lib/formatters';
import {
  PackageCheck,
  ScanLine,
  Cpu,
  Radio,
  Camera,
  Gauge,
  RefreshCw,
  ArrowRight,
  Clock
} from 'lucide-react';

interface OperatorDashboardProps {
  queue?: WarehouseQueue;
  machineState?: MachineState;
  pipelineSnapshot?: PipelineSnapshot | null;
  onNavigate: (tab: string, orderId?: string) => void;
  onSendToConveyor?: (orderId: string) => void;
}

export const OperatorDashboard: React.FC<OperatorDashboardProps> = ({
  pipelineSnapshot: propSnapshot,
  onNavigate
}) => {
  const [summary, setSummary] = useState<OperatorDashboardSummary | null>(null);
  const [snapshot, setSnapshot] = useState<PipelineSnapshot | null>(propSnapshot || null);
  const [progress, setProgress] = useState<ParcelProgressReport | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (propSnapshot) setSnapshot(propSnapshot);
  }, [propSnapshot]);

  const fetchDashboardData = useCallback(async () => {
    try {
      const [sumData, snapData, progData] = await Promise.all([
        apiFetch<OperatorDashboardSummary>('/operator/dashboard-summary'),
        propSnapshot
          ? Promise.resolve(propSnapshot)
          : apiFetch<PipelineSnapshot>('/operator/pipeline/state').catch(() => null),
        apiFetch<ParcelProgressReport>('/operator/pipeline/progress').catch(() => null)
      ]);
      setSummary(sumData);
      if (snapData) setSnapshot(snapData);
      if (progData && Array.isArray(progData.steps)) setProgress(progData);
      setError(null);
    } catch (err: any) {
      setError(err.message || 'Failed to load warehouse summary');
    } finally {
      setLoading(false);
    }
  }, [propSnapshot]);

  useEffect(() => {
    fetchDashboardData();
    const socket = getSocket();

    const refresh = () => {
      fetchDashboardData();
    };

    const handlePipelineState = (snap: PipelineSnapshot) => {
      if (snap?.devices) setSnapshot(snap);
      fetchDashboardData();
    };

    socket.on('order:created', refresh);
    socket.on('order:status:changed', refresh);
    socket.on('order:status_changed', refresh);
    socket.on('warehouse:queue_updated', refresh);
    socket.on('parcel:label_created', refresh);
    socket.on('scan:result', refresh);
    socket.on('sensor:triggered', refresh);
    socket.on('command:updated', refresh);
    socket.on('sorting:completed', refresh);
    socket.on('disposal:recorded', refresh);
    socket.on('device:heartbeat', refresh);
    socket.on('pipeline:state', handlePipelineState);

    return () => {
      socket.off('order:created', refresh);
      socket.off('order:status:changed', refresh);
      socket.off('order:status_changed', refresh);
      socket.off('warehouse:queue_updated', refresh);
      socket.off('parcel:label_created', refresh);
      socket.off('scan:result', refresh);
      socket.off('sensor:triggered', refresh);
      socket.off('command:updated', refresh);
      socket.off('sorting:completed', refresh);
      socket.off('disposal:recorded', refresh);
      socket.off('device:heartbeat', refresh);
      socket.off('pipeline:state', handlePipelineState);
    };
  }, [fetchDashboardData]);

  // Measured hardware telemetry (shared truth with OperatorHeader & Conveyor)
  const conveyorDev = snapshot?.devices?.find(d => d.device_id === 'conveyor-esp32');
  const armDev = snapshot?.devices?.find(d => d.device_id === 'arm-esp32');
  const isSim = snapshot?.mode === 'simulator';
  const isEmergency =
    snapshot?.conveyor?.desiredState === 'STOP' &&
    snapshot?.activeFaults?.some(f => f.type === 'ESTOP');

  const getEspDisplay = (dev?: typeof conveyorDev) => {
    if (!snapshot) return { text: 'Connecting', tone: 'text-zinc-600 bg-stone-100 border-stone-200' };
    if (dev?.has_heartbeat) return { text: 'Connected', tone: 'text-emerald-800 bg-emerald-50 border-emerald-200' };
    if (isSim) return { text: 'Simulator', tone: 'text-amber-800 bg-amber-50 border-amber-200' };
    return { text: 'Offline', tone: 'text-red-800 bg-red-50 border-red-200' };
  };

  const conveyorEsp = getEspDisplay(conveyorDev);
  const armEsp = getEspDisplay(armDev);

  const camStatus = snapshot?.camera?.status || 'UNKNOWN';
  const cameraDisplay =
    camStatus === 'ACTIVE'
      ? { text: 'Active', tone: 'text-emerald-800 bg-emerald-50 border-emerald-200' }
      : camStatus === 'READY'
      ? { text: 'Device Available', tone: 'text-teal-800 bg-teal-50 border-teal-200' }
      : camStatus === 'DISCONNECTED'
      ? { text: 'Not Connected', tone: 'text-red-800 bg-red-50 border-red-200' }
      : camStatus === 'ERROR'
      ? { text: 'Error', tone: 'text-red-800 bg-red-50 border-red-200' }
      : { text: 'Checking', tone: 'text-zinc-600 bg-stone-100 border-stone-200' };

  const irKnown = Boolean(snapshot?.irSensors?.known);
  const irActive = snapshot?.irSensors?.ir1 === 'ACTIVE' || snapshot?.irSensors?.ir2 === 'ACTIVE';
  const irDisplay =
    !snapshot || !irKnown
      ? { text: 'Unknown', tone: 'text-zinc-600 bg-stone-100 border-stone-200' }
      : irActive
      ? {
          text: snapshot?.irSensors?.ir2 === 'ACTIVE' ? 'Pick Point Active' : 'Scan Zone Active',
          tone: 'text-amber-800 bg-amber-50 border-amber-200'
        }
      : { text: 'Clear', tone: 'text-emerald-800 bg-emerald-50 border-emerald-200' };

  const beltDesired = snapshot?.conveyor?.desiredState;
  const beltDisplay = !snapshot
    ? { text: 'Unknown', tone: 'text-zinc-600 bg-stone-100 border-stone-200' }
    : isEmergency
    ? { text: 'E-STOP Halted', tone: 'text-red-800 bg-red-50 border-red-300' }
    : beltDesired === 'RUN'
    ? { text: `Running (${snapshot.conveyor.speedPct}%)`, tone: 'text-emerald-800 bg-emerald-50 border-emerald-200' }
    : beltDesired === 'HOLD'
    ? { text: 'On Hold', tone: 'text-amber-800 bg-amber-50 border-amber-200' }
    : { text: 'Stopped', tone: 'text-zinc-700 bg-stone-100 border-stone-300' };

  const labelsPending = summary?.labelsPendingCount ?? 0;
  const labelsPrintedReady = summary?.labelsPrintedReadyCount ?? 0;
  const labelsBlocked = summary?.labelsBlockedCount ?? 0;
  const labelsEligible = summary?.labelsEligibleTotal ?? labelsPending + labelsPrintedReady;

  return (
    <div className="space-y-6 pb-8">
      {/* 1. Page Title & Primary Station Actions */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-stone-300/70">
        <div>
          <h1 className="text-xl font-semibold text-zinc-900 tracking-tight">
            Operations Command Center
          </h1>
          <p className="text-xs text-zinc-600 mt-1">
            Hardware interlock status, packing throughput, label eligibility, and live bin sorting.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <Button
            variant="secondary"
            size="sm"
            onClick={fetchDashboardData}
            icon={<RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />}
          >
            Refresh
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onNavigate('packing')}
            icon={<PackageCheck className="w-3.5 h-3.5" />}
          >
            Packing Table
          </Button>
          <Button
            variant="teal"
            size="sm"
            onClick={() => onNavigate('conveyor')}
            icon={<ScanLine className="w-3.5 h-3.5" />}
          >
            Conveyor &amp; Camera
          </Button>
        </div>
      </div>

      {/* 2. Hardware & Sensor Telemetry Bar */}
      <section className="bg-white border border-stone-200 rounded-lg overflow-hidden">
        <div className="px-4 py-2.5 bg-stone-50 border-b border-stone-200 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-600">
            Hardware &amp; Sensor Telemetry
          </span>
          <span className="text-[11px] font-mono text-zinc-500">
            {snapshot ? (isSim ? 'MODE: SIMULATOR' : 'MODE: LIVE HARDWARE') : 'CONNECTING...'}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-stone-200 text-xs">
          <div className="px-4 py-3 flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 text-zinc-600 font-medium">
              <Cpu className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              Conveyor ESP32
            </span>
            <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold font-mono ${conveyorEsp.tone}`}>
              {conveyorEsp.text}
            </span>
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 text-zinc-600 font-medium">
              <Cpu className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              Arm ESP32
            </span>
            <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold font-mono ${armEsp.tone}`}>
              {armEsp.text}
            </span>
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 text-zinc-600 font-medium">
              <Camera className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              Camera
            </span>
            <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold font-mono ${cameraDisplay.tone}`}>
              {cameraDisplay.text}
            </span>
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 text-zinc-600 font-medium">
              <Radio className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              IR Sensors
            </span>
            <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold font-mono ${irDisplay.tone}`}>
              {irDisplay.text}
            </span>
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 text-zinc-600 font-medium">
              <Gauge className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              Belt State
            </span>
            <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold font-mono ${beltDisplay.tone}`}>
              {beltDisplay.text}
            </span>
          </div>
        </div>
      </section>

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800">
          {error}
        </div>
      )}

      {/* 3. Operational KPI Summary Strip (Unified Single-Truth Aggregates) */}
      <section className="bg-white border border-stone-200 rounded-lg overflow-hidden">
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-stone-200">
          <button
            type="button"
            onClick={() => onNavigate('packing')}
            className="p-4 text-left hover:bg-stone-50 transition-colors cursor-pointer"
          >
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 block">
              Orders Today
            </span>
            <span className="text-2xl font-bold font-mono tabular-nums text-zinc-900 mt-1 block">
              {loading ? '—' : summary?.ordersToday ?? 0}
            </span>
            <span className="text-[11px] text-zinc-500 mt-0.5 block">Active store orders</span>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('packing')}
            className="p-4 text-left hover:bg-stone-50 transition-colors cursor-pointer"
          >
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 block">
              Packing Pending
            </span>
            <span className="text-2xl font-bold font-mono tabular-nums text-amber-700 mt-1 block">
              {loading ? '—' : summary?.packingPendingCount ?? 0}
            </span>
            <span className="text-[11px] text-zinc-500 mt-0.5 block">Awaiting SKU scan</span>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('labels')}
            className="p-4 text-left hover:bg-stone-50 transition-colors cursor-pointer"
          >
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 block">
              QR Awaiting Print
            </span>
            <span className="text-2xl font-bold font-mono tabular-nums text-teal-700 mt-1 block">
              {loading ? '—' : labelsPending}
            </span>
            <span className="text-[11px] text-zinc-500 mt-0.5 block truncate">
              {labelsEligible} eligible &bull; {labelsPrintedReady} printed
              {labelsBlocked > 0 ? ` • ${labelsBlocked} blocked` : ''}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('conveyor')}
            className="p-4 text-left hover:bg-stone-50 transition-colors cursor-pointer"
          >
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 block">
              Sorted Today
            </span>
            <span className="text-2xl font-bold font-mono tabular-nums text-emerald-700 mt-1 block">
              {loading ? '—' : summary?.sortedToday ?? 0}
            </span>
            <span className="text-[11px] text-zinc-500 mt-0.5 block">Placed in Bins 1–3</span>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('logs')}
            className="p-4 text-left hover:bg-stone-50 transition-colors cursor-pointer col-span-2 sm:col-span-1"
          >
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 block">
              Disposal (Bin 4)
            </span>
            <span className="text-2xl font-bold font-mono tabular-nums text-red-700 mt-1 block">
              {loading ? '—' : summary?.disposalCount ?? 0}
            </span>
            <span className="text-[11px] text-zinc-500 mt-0.5 block">Rejected / unlabelled</span>
          </button>
        </div>
      </section>

      {/* Live 2-IR Pipeline Progress Checklist & QR Status */}
      <LiveParcelChecklist
        progress={progress}
        compact
        title="Live Parcel Pipeline Checklist (IR1 → Camera QR → IR2 → Arm)"
        onOpenConveyor={() => onNavigate('conveyor')}
      />

      {/* 4 & 5. Asymmetric Main Grid: Physical Destinations (4 cols) + Recent Orders Table (8 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Physical Destination Overview */}
        <section className="lg:col-span-4 bg-white border border-stone-200 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-stone-200 flex items-center justify-between gap-2 bg-stone-50">
            <div>
              <h2 className="text-sm font-semibold text-zinc-900">Physical Sort Bins</h2>
              <p className="text-[11px] text-zinc-500">Canonical 4-bin actuator assignment</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('labels')}
              className="text-xs font-medium text-teal-700 hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              Labels <ArrowRight className="w-3 h-3" />
            </button>
          </div>

          <div className="divide-y divide-stone-200">
            {CANONICAL_BINS.map(spec => {
              const dbBin = summary?.bins?.find(b => b.id === spec.binId || b.bin_number === spec.binNumber);
              const parcelCount = dbBin?.parcel_count ?? 0;
              const isActive = dbBin ? dbBin.is_active === 1 : true;

              return (
                <div key={spec.binId} className="px-4 py-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="w-7 h-7 rounded bg-stone-100 border border-stone-200 flex items-center justify-center font-mono text-xs font-bold text-zinc-700 shrink-0">
                      B{spec.binNumber}
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${spec.color.dotClass}`} />
                        <span className="text-sm font-semibold text-zinc-900 truncate">{spec.displayName}</span>
                      </div>
                      <span className="text-[11px] text-zinc-500 block">
                        {spec.isDisposal ? 'Reject / No QR Policy' : `Route: ${spec.routeCode} • ${isActive ? 'Active' : 'Inactive'}`}
                      </span>
                    </div>
                  </div>

                  <div className="text-right shrink-0">
                    <span className="text-lg font-bold font-mono tabular-nums text-zinc-900 block leading-none">
                      {parcelCount}
                    </span>
                    <span className="text-[11px] text-zinc-500">
                      {spec.isDisposal ? 'disposed' : 'sorted'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Recent Customer Orders */}
        <section className="lg:col-span-8 bg-white border border-stone-200 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-stone-200 flex items-center justify-between gap-2 bg-stone-50">
            <div>
              <h2 className="text-sm font-semibold text-zinc-900">Recent Customer Orders</h2>
              <p className="text-[11px] text-zinc-500">Active customer orders entering Packing and Label stations</p>
            </div>
            <Button variant="secondary" size="sm" onClick={() => onNavigate('packing')}>
              Packing Table
            </Button>
          </div>

          {!summary || summary.recentOrders.length === 0 ? (
            <div className="py-12 text-center text-xs text-zinc-500">
              No active customer orders recorded yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-stone-200 bg-stone-50/70 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                    <th className="py-2.5 px-4">Order</th>
                    <th className="py-2.5 px-3">Items / Customer</th>
                    <th className="py-2.5 px-3">Destination</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3">QR Label</th>
                    <th className="py-2.5 px-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {summary.recentOrders.map(order => {
                    const binSpec =
                      order.status === 'DISPOSED'
                        ? getCanonicalBinByCode('DISPOSAL')
                        : getCanonicalBinByCode(order.destination_city);
                    const canPack = ['CONFIRMED', 'PICKING', 'PICKED', 'PACKING'].includes(order.status);
                    const canLabel = order.status === 'PACKED';

                    return (
                      <tr key={order.id} className="hover:bg-stone-50/70">
                        <td className="py-2.5 px-4 font-mono font-semibold text-zinc-900 whitespace-nowrap">
                          {order.id}
                        </td>
                        <td className="py-2.5 px-3 max-w-[220px]">
                          <div className="font-medium text-zinc-900 truncate">
                            {order.items_summary || order.primary_item_name || `${order.item_count || 1} item(s)`}
                          </div>
                          <div className="text-[11px] text-zinc-500 truncate">
                            {order.customer_name || 'Customer'}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          {binSpec ? (
                            <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${binSpec.color.badgeClass}`}>
                              {binSpec.displayName}
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded border bg-red-50 text-red-700 border-red-200 text-[11px] font-semibold">
                              {order.destination_city || 'Blocked'}
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <StatusPill status={order.status} size="sm" />
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap font-mono text-[11px] text-zinc-600">
                          {order.status === 'DISPOSED'
                            ? 'No QR (Disposed)'
                            : order.label_print_count && order.label_print_count > 0
                            ? `Printed (${order.label_print_count}x)`
                            : order.parcel_id
                            ? 'Generated (Unprinted)'
                            : 'Pending'}
                        </td>
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          {canPack && (
                            <Button variant="secondary" size="sm" onClick={() => onNavigate('packing', order.id)}>
                              Pack
                            </Button>
                          )}
                          {canLabel && (
                            <Button variant="teal" size="sm" onClick={() => onNavigate('labels')}>
                              Label
                            </Button>
                          )}
                          {!canPack && !canLabel && (
                            <span className="text-[11px] text-zinc-400">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* 6. Recent Sorting & Scan Activity Table */}
      <section className="bg-white border border-stone-200 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-stone-200 flex items-center justify-between gap-2 bg-stone-50">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900">Recent Sorting Activity</h2>
            <p className="text-[11px] text-zinc-500">Latest optical QR decodes, destination resolutions, and placements</p>
          </div>
          <Button variant="secondary" size="sm" onClick={() => onNavigate('logs')}>
            Audit Logs
          </Button>
        </div>

        {!summary || summary.recentActivity.length === 0 ? (
          <div className="py-10 text-center text-xs text-zinc-500">
            No scan or sorting events recorded yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="border-b border-stone-200 bg-stone-50/70 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  <th className="py-2.5 px-4">Time</th>
                  <th className="py-2.5 px-3">Order / Parcel</th>
                  <th className="py-2.5 px-3">Product</th>
                  <th className="py-2.5 px-3">Scan Result</th>
                  <th className="py-2.5 px-3">Destination</th>
                  <th className="py-2.5 px-4">Routing State</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {summary.recentActivity.map(act => {
                  const destSpec = getCanonicalBinByCode(act.destination);
                  const isAccepted = act.scanResult === 'ACCEPTED';
                  const isDisposal = act.scanResult === 'DISPOSABLE_FALLBACK' || act.destination === 'Disposal';

                  return (
                    <tr key={act.id} className="hover:bg-stone-50/70">
                      <td className="py-2.5 px-4 font-mono text-[11px] text-zinc-500 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1.5">
                          <Clock className="w-3 h-3 text-zinc-400" />
                          {formatDateTime(act.timestamp)}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-mono font-semibold text-zinc-900 whitespace-nowrap">
                        {act.orderId || act.parcelId || 'Unlabelled'}
                      </td>
                      <td className="py-2.5 px-3 text-zinc-800 max-w-[220px] truncate">
                        {act.productSummary || '—'}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${
                            isAccepted
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              : isDisposal
                              ? 'bg-red-50 text-red-800 border-red-200'
                              : 'bg-amber-50 text-amber-800 border-amber-200'
                          }`}
                        >
                          {isAccepted ? 'Valid QR' : isDisposal ? 'Disposal' : act.scanResult}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        {destSpec ? (
                          <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${destSpec.color.badgeClass}`}>
                            {destSpec.displayName}
                          </span>
                        ) : (
                          <span className="font-mono text-zinc-500">{act.destination}</span>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-zinc-700">{act.routingState}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
