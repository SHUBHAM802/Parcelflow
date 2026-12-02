import React, { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '../../../shared/lib/api';
import { getSocket } from '../../../shared/lib/socket';
import { getCanonicalBinByCode } from '../../../shared/bins';
import { formatDateTime } from '../../../shared/lib/formatters';
import { Button } from '../../../shared/components/Button';
import { History, Search, RefreshCw } from 'lucide-react';

interface AuditRow {
  id: string;
  timestamp: string;
  type: string;
  category: string;
  source?: string;
  destination?: string;
  entity_id?: string | null;
  product_name?: string | null;
  result?: string;
  details: string;
  actor: string;
}

export const OperatorLogs: React.FC = () => {
  const [logs, setLogs] = useState<AuditRow[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [categoryGroup, setCategoryGroup] = useState('ALL');
  const [destFilter, setDestFilter] = useState('ALL');
  const [dateFilter, setDateFilter] = useState('');

  const fetchLogs = useCallback(async () => {
    setIsLoading(true);
    try {
      const data = await apiFetch<AuditRow[]>('/warehouse/audit-logs');
      setLogs(Array.isArray(data) ? data : []);
    } catch (err) {
      console.error(err);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchLogs();
    const socket = getSocket();
    const refresh = () => {
      fetchLogs();
    };
    socket.on('order:status:changed', refresh);
    socket.on('scan:result', refresh);
    socket.on('disposal:recorded', refresh);
    socket.on('sorting:completed', refresh);
    return () => {
      socket.off('order:status:changed', refresh);
      socket.off('scan:result', refresh);
      socket.off('disposal:recorded', refresh);
      socket.off('sorting:completed', refresh);
    };
  }, [fetchLogs]);

  const matchesCategoryGroup = (row: AuditRow): boolean => {
    if (categoryGroup === 'ALL') return true;
    const t = (row.type || row.category || '').toUpperCase();
    if (categoryGroup === 'ORDERS_PACKING') {
      return ['ORDER_CREATED', 'ORDER_STATUS', 'PACKING_STARTED', 'BARCODE_VERIFIED', 'ORDER_PACKED'].includes(t);
    }
    if (categoryGroup === 'LABELS') {
      return ['LABEL_GENERATED', 'LABEL_PRINTED', 'LABEL_REPRINTED'].includes(t);
    }
    if (categoryGroup === 'SCAN_ROUTING') {
      return [
        'PARCEL_DETECTED',
        'SCAN_ACCEPTED',
        'SCAN_REJECTED',
        'DESTINATION_RESOLVED',
        'ROUTE_COMMAND_SENT',
        'ESP32_ACK_RECEIVED',
        'SORT_COMPLETED',
        'SORTING'
      ].includes(t);
    }
    if (categoryGroup === 'DISPOSAL') {
      return t.includes('DISPOS');
    }
    if (categoryGroup === 'INVENTORY') {
      return ['STOCK_ADJUSTED', 'HARDWARE_INVENTORY_UPDATED'].includes(t);
    }
    if (categoryGroup === 'HARDWARE_ALERTS') {
      return ['HARDWARE_ERROR', 'CAMERA_DISCONNECTED', 'HARDWARE_COMMAND', 'ALERT_CREATED', 'ALERT_RESOLVED', 'CALIBRATION_UPDATED'].includes(t);
    }
    return true;
  };

  const filtered = logs.filter(l => {
    if (!matchesCategoryGroup(l)) return false;
    if (destFilter !== 'ALL') {
      const d = (l.destination || '').toLowerCase();
      if (d !== destFilter.toLowerCase()) return false;
    }
    if (dateFilter && !(l.timestamp || '').startsWith(dateFilter)) {
      return false;
    }
    if (search.trim()) {
      const q = search.toLowerCase();
      return (
        (l.entity_id || '').toLowerCase().includes(q) ||
        (l.product_name || '').toLowerCase().includes(q) ||
        (l.details || '').toLowerCase().includes(q) ||
        (l.actor || '').toLowerCase().includes(q) ||
        (l.type || '').toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <div className="space-y-6 pb-16">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-stone-200">
        <div>
          <h1 className="text-2xl font-bold text-zinc-900 tracking-tight flex items-center gap-2.5">
            <History className="w-6 h-6 text-teal-700" />
            <span>Audit Logs</span>
          </h1>
          <p className="text-xs text-zinc-500 mt-1">
            Chronological audit trail of genuine orders, packing verifications, QR label events, conveyor scans, Disposal routes, and hardware inventory updates.
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={fetchLogs}
          icon={<RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />}
        >
          Refresh Audits
        </Button>
      </div>

      {/* Filter Bar */}
      <div className="bg-white border border-stone-200 rounded-lg p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
        <div className="relative">
          <Search className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search order ID, parcel, or details..."
            className="w-full h-9 pl-9 pr-3 bg-zinc-50 border border-zinc-300 rounded-lg text-zinc-900"
          />
        </div>

        <select
          value={categoryGroup}
          onChange={e => setCategoryGroup(e.target.value)}
          className="h-9 px-3 bg-zinc-50 border border-zinc-300 rounded-lg text-zinc-800"
        >
          <option value="ALL">All Event Types ({logs.length})</option>
          <option value="ORDERS_PACKING">Orders &amp; Packing</option>
          <option value="LABELS">QR Labels Printed / Reprinted</option>
          <option value="SCAN_ROUTING">Scans, ESP32 Routing &amp; Placement</option>
          <option value="DISPOSAL">Disposal Events</option>
          <option value="INVENTORY">Floor Inventory Updates</option>
          <option value="HARDWARE_ALERTS">Hardware Errors &amp; Alerts</option>
        </select>

        <select
          value={destFilter}
          onChange={e => setDestFilter(e.target.value)}
          className="h-9 px-3 bg-zinc-50 border border-zinc-300 rounded-lg text-zinc-800"
        >
          <option value="ALL">All Destinations</option>
          <option value="Maharashtra">Maharashtra (Bin 1)</option>
          <option value="Pune">Pune (Bin 2)</option>
          <option value="Delhi">Delhi (Bin 3)</option>
          <option value="Disposal">Disposal (Bin 4)</option>
        </select>

        <input
          type="date"
          value={dateFilter}
          onChange={e => setDateFilter(e.target.value)}
          aria-label="Filter audit logs by date"
          className="h-9 px-3 bg-zinc-50 border border-zinc-300 rounded-lg text-zinc-800 font-mono"
        />
      </div>

      {/* Audit Ledger Table */}
      <div className="bg-white border border-stone-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="border-b border-zinc-200 bg-zinc-50 text-zinc-500 font-semibold uppercase tracking-wider text-[10px]">
                <th className="py-3 px-4">Timestamp</th>
                <th className="py-3 px-3">Event Type</th>
                <th className="py-3 px-3">Order / Parcel ID</th>
                <th className="py-3 px-3">Product / Item</th>
                <th className="py-3 px-3">Destination</th>
                <th className="py-3 px-3">Actor / Source</th>
                <th className="py-3 px-4">Result &amp; Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-zinc-400">
                    No matching audit records found.
                  </td>
                </tr>
              ) : (
                filtered.map((l, idx) => {
                  const destSpec = getCanonicalBinByCode(l.destination);
                  const isDisposal = l.type?.includes('DISPOS') || l.destination === 'Disposal';

                  return (
                    <tr key={l.id || idx} className="hover:bg-zinc-50/60 transition-colors align-top">
                      <td className="py-2.5 px-4 font-mono text-[11px] text-zinc-500 whitespace-nowrap">
                        {formatDateTime(l.timestamp)}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                            isDisposal
                              ? 'bg-rose-50 text-rose-700 border-rose-200'
                              : 'bg-zinc-100 text-zinc-800 border-zinc-200'
                          }`}
                        >
                          {l.type}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-mono font-bold text-zinc-900 whitespace-nowrap">
                        {l.entity_id || '—'}
                      </td>
                      <td className="py-2.5 px-3 text-zinc-700 max-w-[180px] truncate">
                        {l.product_name || '—'}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        {destSpec ? (
                          <span className={`px-2 py-0.5 rounded border text-[10px] font-bold ${destSpec.color.badgeClass}`}>
                            {destSpec.displayName}
                          </span>
                        ) : (
                          <span className="text-zinc-400">{l.destination || '—'}</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-zinc-600 whitespace-nowrap">
                        <span className="font-medium text-zinc-800">{l.actor}</span>
                        {l.source && <span className="block text-[10px] text-zinc-400 font-mono">{l.source}</span>}
                      </td>
                      <td className="py-2.5 px-4 text-zinc-700">
                        {l.result && (
                          <span className="text-[10px] font-semibold text-teal-800 mr-1.5">
                            [{l.result}]
                          </span>
                        )}
                        {l.details}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
