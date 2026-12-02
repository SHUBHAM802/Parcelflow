import React, { useState, useEffect, useCallback } from 'react';
import { MachineState, OperatorDashboardSummary, WarehouseQueue } from '../../types';
import { CameraStatusSnapshot, PipelineSnapshot } from '../../shared/events';
import { apiFetch } from '../../shared/lib/api';
import { getSocket } from '../../shared/lib/socket';
import { useToast } from '../../shared/store/toastContext';
import { OperatorHeader } from './components/OperatorHeader';
import { OperatorSidebar } from './components/OperatorSidebar';
import { OperatorDashboard } from './pages/OperatorDashboard';
import { OperatorPacking } from './pages/OperatorPacking';
import { OperatorLabels } from './pages/OperatorLabels';
import { OperatorConveyor } from './pages/OperatorConveyor';
import { OperatorInventory } from './pages/OperatorInventory';
import { OperatorAlerts } from './pages/OperatorAlerts';
import { OperatorLogs } from './pages/OperatorLogs';

export const OperatorPortal: React.FC = () => {
  const { showToast } = useToast();

  const resolveTabFromPath = (): { tab: string; redirectedFrom?: string } => {
    const path = window.location.pathname.toLowerCase();
    const sub = path.replace(/^\/operator\/?/, '').split('/')[0];
    const validTabs = ['dashboard', 'packing', 'labels', 'conveyor', 'inventory', 'alerts', 'logs'];
    if (sub === 'orders' || sub === 'queue') {
      return { tab: 'dashboard', redirectedFrom: sub };
    }
    if (sub === 'picking') {
      return { tab: 'packing', redirectedFrom: sub };
    }
    if (validTabs.includes(sub)) return { tab: sub };
    return { tab: 'dashboard' };
  };

  const [activeTab, setActiveTab] = useState<string>(() => resolveTabFromPath().tab);
  const [selectedOrderId, setSelectedOrderId] = useState<string>('');
  const [pipelineSnapshot, setPipelineSnapshot] = useState<PipelineSnapshot | null>(null);
  const [dashboardSummary, setDashboardSummary] = useState<OperatorDashboardSummary | null>(null);

  // Sync with browser URL navigation & redirect removed sub-routes safely
  useEffect(() => {
    const syncRoute = () => {
      const resolved = resolveTabFromPath();
      setActiveTab(resolved.tab);
      if (resolved.redirectedFrom) {
        const targetUrl = resolved.tab === 'dashboard' ? '/operator' : `/operator/${resolved.tab}`;
        window.history.replaceState(null, '', targetUrl);
      }
    };
    syncRoute();
    window.addEventListener('popstate', syncRoute);
    return () => window.removeEventListener('popstate', syncRoute);
  }, []);

  const handleSelectTab = (tab: string, orderId?: string) => {
    if (orderId) setSelectedOrderId(orderId);
    setActiveTab(tab);
    const targetUrl = tab === 'dashboard' ? '/operator' : `/operator/${tab}`;
    if (window.location.pathname.toLowerCase() !== targetUrl) {
      window.history.pushState(null, '', targetUrl);
    }
  };

  const [machineState, setMachineState] = useState<MachineState>({
    conveyor: 'STOPPED',
    sensor: 'IDLE',
    robot: 'IDLE',
    esp32: 'OFFLINE',
    wifi: 'DISCONNECTED',
    motorRpm: 0,
    cameraFps: 0,
    cameraResolution: '',
    activeOrderId: null,
    activeOrderCity: null,
    activeOrderBin: null
  });

  const [queue, setQueue] = useState<WarehouseQueue>({
    newOrders: [],
    picking: [],
    packing: [],
    ready: [],
    conveyor: [],
    dispatched: [],
    disposed: []
  });

  const [alertCount, setAlertCount] = useState<number>(0);

  const syncCameraIntoSnapshot = useCallback((camera: CameraStatusSnapshot) => {
    setPipelineSnapshot(prev => (prev ? { ...prev, camera } : prev));
  }, []);

  const fetchPipelineSnapshot = useCallback(() => {
    apiFetch<PipelineSnapshot>('/operator/pipeline/state')
      .then(data => {
        setPipelineSnapshot(data);
        const convDev = data.devices?.find(d => d.device_id === 'conveyor-esp32');
        setMachineState(prev => ({
          ...prev,
          esp32: convDev?.is_online ? 'ONLINE' : 'OFFLINE',
          wifi: convDev?.is_online ? 'CONNECTED' : 'DISCONNECTED',
          conveyor: (data.conveyor?.machineConveyor as any) || (data.conveyor?.desiredState === 'RUN' ? 'RUNNING' : 'STOPPED'),
          sensor: data.irSensors?.ir1 === 'ACTIVE' || data.irSensors?.ir2 === 'ACTIVE' ? 'ACTIVE' : 'IDLE',
          robot: data.robotArm?.state || 'IDLE',
          motorRpm: data.conveyor?.motorRpm || 0,
          activeOrderId: data.currentParcel?.order_id || null,
          activeOrderCity: data.currentParcel?.destination_city || null,
          activeOrderBin: data.currentParcel?.bin_label || null
        }));
      })
      .catch(console.error);
  }, []);

  const fetchSummary = useCallback(() => {
    apiFetch<OperatorDashboardSummary>('/operator/dashboard-summary')
      .then(setDashboardSummary)
      .catch(console.error);
  }, []);

  const fetchQueue = useCallback(() => {
    apiFetch<WarehouseQueue>('/warehouse/queue')
      .then(setQueue)
      .catch(console.error);
  }, []);

  const fetchAlerts = useCallback(() => {
    apiFetch<any[]>('/warehouse/alerts')
      .then(data => setAlertCount(Array.isArray(data) ? data.filter(a => !a.resolved).length : 0))
      .catch(console.error);
  }, []);

  const refreshAll = useCallback(() => {
    fetchPipelineSnapshot();
    fetchSummary();
    fetchQueue();
    fetchAlerts();
  }, [fetchPipelineSnapshot, fetchSummary, fetchQueue, fetchAlerts]);

  // Passive device probe on Operator Portal mount so Header & Dashboard match Conveyor camera state immediately
  useEffect(() => {
    let cancelled = false;
    const probeCameraAvailability = async () => {
      if (typeof navigator === 'undefined') return;
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
        try {
          const res = await apiFetch<{ camera?: CameraStatusSnapshot }>('/operator/camera-status', {
            method: 'POST',
            body: JSON.stringify({
              status: 'DISCONNECTED',
              error: 'Browser camera API is unavailable in this session.'
            })
          });
          if (!cancelled && res?.camera) syncCameraIntoSnapshot(res.camera);
        } catch {}
        return;
      }

      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const videoInputs = devices.filter(d => d.kind === 'videoinput');
        const nextStatus = videoInputs.length > 0 ? 'READY' : 'DISCONNECTED';
        const chosen = videoInputs[0];
        const res = await apiFetch<{ camera?: CameraStatusSnapshot }>('/operator/camera-status', {
          method: 'POST',
          body: JSON.stringify({
            status: nextStatus,
            deviceLabel: chosen?.label || (videoInputs.length > 0 ? 'Inspection Camera' : null),
            error: videoInputs.length === 0 ? 'No physical camera detected on operator workstation.' : null
          })
        });
        if (!cancelled && res?.camera) syncCameraIntoSnapshot(res.camera);
      } catch {
        try {
          const res = await apiFetch<{ camera?: CameraStatusSnapshot }>('/operator/camera-status', {
            method: 'POST',
            body: JSON.stringify({
              status: 'DISCONNECTED',
              error: 'Unable to enumerate camera devices.'
            })
          });
          if (!cancelled && res?.camera) syncCameraIntoSnapshot(res.camera);
        } catch {}
      }
    };

    probeCameraAvailability();
    return () => {
      cancelled = true;
    };
  }, [syncCameraIntoSnapshot]);

  useEffect(() => {
    refreshAll();

    const socket = getSocket();

    const handlePipelineState = (snapshot: PipelineSnapshot) => {
      if (snapshot && snapshot.devices) {
        setPipelineSnapshot(snapshot);
      } else {
        fetchPipelineSnapshot();
      }
    };

    const handleQueueChange = () => {
      fetchQueue();
      fetchAlerts();
      fetchSummary();
      fetchPipelineSnapshot();
    };

    const handleAlertCreated = (alert: any) => {
      if (alert?.message) {
        showToast(
          `ALERT [${String(alert.severity || 'warning').toUpperCase()}]: ${alert.message}`,
          alert.severity === 'critical' ? 'error' : 'warning'
        );
      }
      fetchAlerts();
    };

    socket.on('pipeline:state', handlePipelineState);
    socket.on('device:heartbeat', fetchPipelineSnapshot);
    socket.on('conveyor:desired', fetchPipelineSnapshot);
    socket.on('scan:result', handleQueueChange);
    socket.on('sorting:completed', handleQueueChange);
    socket.on('order:created', handleQueueChange);
    socket.on('order:status:changed', handleQueueChange);
    socket.on('warehouse:queue_updated', handleQueueChange);
    socket.on('parcel:label_created', handleQueueChange);
    socket.on('alert:resolved', fetchAlerts);
    socket.on('disposal:recorded', handleQueueChange);
    socket.on('alert:created', handleAlertCreated);

    return () => {
      socket.off('pipeline:state', handlePipelineState);
      socket.off('device:heartbeat', fetchPipelineSnapshot);
      socket.off('conveyor:desired', fetchPipelineSnapshot);
      socket.off('scan:result', handleQueueChange);
      socket.off('sorting:completed', handleQueueChange);
      socket.off('order:created', handleQueueChange);
      socket.off('order:status:changed', handleQueueChange);
      socket.off('warehouse:queue_updated', handleQueueChange);
      socket.off('parcel:label_created', handleQueueChange);
      socket.off('alert:resolved', fetchAlerts);
      socket.off('disposal:recorded', handleQueueChange);
      socket.off('alert:created', handleAlertCreated);
    };
  }, [refreshAll, fetchPipelineSnapshot, fetchSummary, fetchQueue, fetchAlerts, showToast]);

  const pendingPackingCount =
    dashboardSummary?.packingPendingCount ??
    ((queue.newOrders?.length || 0) + (queue.picking?.length || 0) + (queue.packing?.length || 0));

  // Strictly match Dashboard "QR Labels Pending" and Label Studio "Awaiting Print"
  const pendingLabelsCount = dashboardSummary?.labelsPendingCount ?? (queue.ready?.length || 0);

  const badgeCounts = {
    packing: pendingPackingCount,
    labels: pendingLabelsCount,
    alerts: alertCount
  };

  return (
    <div className="min-h-screen md:h-screen md:overflow-hidden bg-[#f4f3ef] text-zinc-900 flex flex-col">
      <OperatorHeader
        machineState={machineState}
        pipelineSnapshot={pipelineSnapshot}
        onRefresh={refreshAll}
      />

      <div className="flex-1 flex flex-col md:flex-row min-h-0">
        <OperatorSidebar
          activeTab={activeTab}
          onSelectTab={(tab) => handleSelectTab(tab)}
          badgeCounts={badgeCounts}
        />

        <main className="flex-1 min-w-0 min-h-0 md:overflow-y-auto">
          <div className="max-w-[1440px] mx-auto p-4 sm:p-6">
            {activeTab === 'dashboard' && (
              <OperatorDashboard
                queue={queue}
                machineState={machineState}
                pipelineSnapshot={pipelineSnapshot}
                onNavigate={(tab, orderId) => handleSelectTab(tab, orderId)}
              />
            )}

            {activeTab === 'labels' && <OperatorLabels onStatusUpdated={refreshAll} />}

            {activeTab === 'conveyor' && (
              <OperatorConveyor
                machineState={machineState}
                onMachineStateChange={setMachineState}
                initialSnapshot={pipelineSnapshot}
                onSnapshotChange={setPipelineSnapshot}
                onCameraStatusSynced={syncCameraIntoSnapshot}
              />
            )}

            {activeTab === 'inventory' && <OperatorInventory />}
            {activeTab === 'alerts' && <OperatorAlerts />}
            {activeTab === 'logs' && <OperatorLogs />}
          </div>
        </main>
      </div>
    </div>
  );
};
