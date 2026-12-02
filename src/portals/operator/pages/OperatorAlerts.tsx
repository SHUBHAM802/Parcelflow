import React, { useState, useEffect, useCallback } from 'react';
import { AlertItem } from '../../../types';
import { apiFetch } from '../../../shared/lib/api';
import { getSocket } from '../../../shared/lib/socket';
import { formatDateTime } from '../../../shared/lib/formatters';
import { Button } from '../../../shared/components/Button';
import { EmptyState } from '../../../shared/components/EmptyState';
import { useToast } from '../../../shared/store/toastContext';
import { AlertTriangle, AlertCircle, Info, CheckCircle2 } from 'lucide-react';

export const OperatorAlerts: React.FC = () => {
  const { showToast } = useToast();
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [showResolved, setShowResolved] = useState(false);
  const [isLoading, setIsLoading] = useState(true);

  const fetchAlerts = useCallback(() => {
    setIsLoading(true);
    apiFetch<AlertItem[]>('/warehouse/alerts')
      .then(data => setAlerts(Array.isArray(data) ? data : []))
      .catch(console.error)
      .finally(() => setIsLoading(false));
  }, []);

  useEffect(() => {
    fetchAlerts();
    const socket = getSocket();
    const refresh = () => {
      fetchAlerts();
    };
    socket.on('alert:created', refresh);
    socket.on('alert:resolved', refresh);
    socket.on('disposal:recorded', refresh);
    return () => {
      socket.off('alert:created', refresh);
      socket.off('alert:resolved', refresh);
      socket.off('disposal:recorded', refresh);
    };
  }, [fetchAlerts]);

  const handleResolveAlert = async (id: string) => {
    try {
      await apiFetch(`/warehouse/alerts/${id}/resolve`, { method: 'POST' });
      showToast('Alert resolved', 'success');
      fetchAlerts();
    } catch (err: any) {
      showToast(err.message || 'Failed to resolve', 'error');
    }
  };

  const handleMarkAllRead = async () => {
    try {
      await apiFetch('/warehouse/alerts/read-all', { method: 'POST' });
      showToast('All alerts marked read', 'info');
      fetchAlerts();
    } catch (err: any) {
      showToast(err.message || 'Failed to mark alerts read', 'error');
    }
  };

  const visibleAlerts = showResolved ? alerts : alerts.filter(a => !a.resolved);
  const openCount = alerts.filter(a => !a.resolved).length;
  const unreadCount = alerts.filter(a => !a.resolved && !a.is_read).length;

  return (
    <div className="space-y-6 pb-16">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-stone-200">
        <div>
          <h1 className="text-2xl font-bold text-zinc-900 tracking-tight">System &amp; Hardware Alerts</h1>
          <p className="text-xs text-zinc-500 mt-1">
            Live alerts triggered by Disposal events, stock thresholds, camera disconnects, and ESP32 communication faults ({openCount} open, {unreadCount} unread).
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setShowResolved(v => !v)}
          >
            {showResolved ? 'Show Open Only' : `Show History (${alerts.length})`}
          </Button>
          {unreadCount > 0 && (
            <Button variant="secondary" size="sm" onClick={handleMarkAllRead}>
              Mark All Read
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={fetchAlerts}>
            {isLoading ? 'Refreshing...' : 'Refresh'}
          </Button>
        </div>
      </div>

      {visibleAlerts.length === 0 ? (
        <div className="bg-white border border-stone-200 rounded-lg p-12">
          <EmptyState
            icon={<CheckCircle2 className="w-10 h-10 text-emerald-500 stroke-1" />}
            title="All systems operational"
            message="No open warnings, stockouts, camera errors, or disposal alerts."
          />
        </div>
      ) : (
        <div className="space-y-3">
          {visibleAlerts.map(alert => {
            const isCritical = alert.severity === 'critical';
            const isWarning = alert.severity === 'warning';
            const isResolved = !!alert.resolved;

            return (
              <div
                key={alert.id}
                className={`p-4 rounded-lg border flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-xs transition-all ${
                  isResolved
                    ? 'bg-zinc-50/70 border-zinc-200 text-zinc-500 opacity-75'
                    : isCritical
                    ? 'bg-red-50 border-red-200 text-red-950'
                    : isWarning
                    ? 'bg-amber-50 border-amber-200 text-amber-950'
                    : 'bg-zinc-50 border-zinc-200 text-zinc-800'
                }`}
              >
                <div className="flex items-start gap-3">
                  {isCritical && <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />}
                  {isWarning && <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />}
                  {!isCritical && !isWarning && <Info className="w-5 h-5 text-zinc-500 shrink-0 mt-0.5" />}

                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-bold">{alert.type}</span>
                      <span className="text-[10px] uppercase font-bold px-1.5 py-0.2 rounded bg-white/70 border">
                        {alert.severity}
                      </span>
                      {alert.order_id && (
                        <span className="text-[10px] font-mono font-bold px-1.5 py-0.2 rounded bg-white/90 border border-zinc-300 text-zinc-800">
                          Order: {alert.order_id}
                        </span>
                      )}
                      {!alert.is_read && !isResolved && (
                        <span className="text-[10px] font-bold px-1.5 py-0.2 rounded bg-teal-600 text-white">
                          NEW
                        </span>
                      )}
                      {isResolved && (
                        <span className="text-[10px] font-bold px-1.5 py-0.2 rounded bg-emerald-100 text-emerald-700">
                          RESOLVED
                        </span>
                      )}
                    </div>
                    <p className="mt-1">{alert.message}</p>
                    <span className="text-[10px] opacity-75 font-mono mt-1 block">
                      Triggered: {formatDateTime(alert.created_at)}
                    </span>
                  </div>
                </div>

                {!isResolved && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => handleResolveAlert(alert.id)}
                    className="shrink-0 bg-white self-start sm:self-center"
                  >
                    Mark Resolved
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
