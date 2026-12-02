import React, { useState, useEffect, useCallback } from 'react';
import { HardwareComponentItem } from '../../../types';
import { apiFetch } from '../../../shared/lib/api';
import { Button } from '../../../shared/components/Button';
import { Modal } from '../../../shared/components/Modal';
import { EmptyState } from '../../../shared/components/EmptyState';
import { useToast } from '../../../shared/store/toastContext';
import {
  Cpu,
  Search,
  Edit,
  MapPin,
  RefreshCw,
  AlertTriangle,
  CheckCircle2,
  HelpCircle,
  PackageCheck
} from 'lucide-react';

const CATEGORIES = [
  'All Categories',
  'Controllers',
  'Sensors',
  'Motor Drivers',
  'Motors & Servos',
  'Power',
  'Wiring & Accessories'
] as const;

export const OperatorInventory: React.FC = () => {
  const { showToast } = useToast();
  const [items, setItems] = useState<HardwareComponentItem[]>([]);
  const [search, setSearch] = useState<string>('');
  const [selectedCategory, setSelectedCategory] = useState<string>('All Categories');
  const [isLoading, setIsLoading] = useState(true);

  // Edit Hardware Item Modal
  const [editingItem, setEditingItem] = useState<HardwareComponentItem | null>(null);
  const [verifiedUnknown, setVerifiedUnknown] = useState(false);
  const [verifiedQty, setVerifiedQty] = useState<string>('0');
  const [spareUnknown, setSpareUnknown] = useState(true);
  const [spareQty, setSpareQty] = useState<string>('0');
  const [usageStatus, setUsageStatus] = useState<HardwareComponentItem['usage_status']>('IN_USE');
  const [locationInput, setLocationInput] = useState('');
  const [notesInput, setNotesInput] = useState('');
  const [saving, setSaving] = useState(false);

  const fetchInventory = useCallback(async () => {
    setIsLoading(true);
    try {
      const data = await apiFetch<HardwareComponentItem[]>('/warehouse/hardware-inventory');
      setItems(Array.isArray(data) ? data : []);
    } catch (err: any) {
      showToast(err.message || 'Failed to load hardware inventory', 'error');
    } finally {
      setIsLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    fetchInventory();
  }, [fetchInventory]);

  const handleOpenEdit = (item: HardwareComponentItem) => {
    setEditingItem(item);
    setVerifiedUnknown(item.verified_quantity === null || item.verified_quantity === undefined);
    setVerifiedQty(item.verified_quantity !== null && item.verified_quantity !== undefined ? String(item.verified_quantity) : '0');
    setSpareUnknown(item.spare_quantity === null || item.spare_quantity === undefined);
    setSpareQty(item.spare_quantity !== null && item.spare_quantity !== undefined ? String(item.spare_quantity) : '0');
    setUsageStatus(item.usage_status);
    setLocationInput(item.location || '');
    setNotesInput(item.notes || '');
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingItem) return;
    setSaving(true);
    try {
      await apiFetch(`/warehouse/hardware-inventory/${editingItem.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          verified_quantity: verifiedUnknown ? null : Math.max(0, Math.floor(Number(verifiedQty) || 0)),
          spare_quantity: spareUnknown ? null : Math.max(0, Math.floor(Number(spareQty) || 0)),
          usage_status: usageStatus,
          location: locationInput.trim(),
          notes: notesInput.trim()
        })
      });
      showToast(`Updated ${editingItem.name} in Floor Inventory`, 'success');
      setEditingItem(null);
      await fetchInventory();
    } catch (err: any) {
      showToast(err.message || 'Failed to update hardware item', 'error');
    } finally {
      setSaving(false);
    }
  };

  const filtered = items.filter(item => {
    const matchesCat = selectedCategory === 'All Categories' || item.category === selectedCategory;
    if (!matchesCat) return false;
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (
      item.name.toLowerCase().includes(q) ||
      item.part_number.toLowerCase().includes(q) ||
      item.location.toLowerCase().includes(q) ||
      item.pin_mapping.toLowerCase().includes(q)
    );
  });

  const confirmedUnitsTotal = items.reduce((sum, i) => sum + (i.verified_quantity || 0), 0);
  const unconfirmedCount = items.filter(i => i.verified_quantity === null || i.usage_status === 'UNCONFIRMED').length;
  const faultyCount = items.filter(i => i.usage_status === 'FAULTY').length;

  const statusBadge = (status: HardwareComponentItem['usage_status']) => {
    switch (status) {
      case 'IN_USE':
        return 'bg-emerald-50 text-emerald-700 border-emerald-200';
      case 'SPARE':
        return 'bg-teal-50 text-teal-700 border-teal-200';
      case 'FAULTY':
        return 'bg-rose-50 text-rose-700 border-rose-200';
      default:
        return 'bg-amber-50 text-amber-800 border-amber-200';
    }
  };

  const statusLabel = (status: HardwareComponentItem['usage_status']) => {
    switch (status) {
      case 'IN_USE':
        return 'In Use';
      case 'SPARE':
        return 'Available Spare';
      case 'FAULTY':
        return 'Faulty';
      default:
        return 'Unconfirmed';
    }
  };

  return (
    <div className="space-y-6 pb-16">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 pb-4 border-b border-stone-200">
        <div>
          <h1 className="text-2xl font-bold text-zinc-900 tracking-tight">Floor Inventory &mdash; Project Electronics BOM</h1>
          <p className="text-xs text-zinc-500 mt-1">
            Verified controllers, sensors, actuators, power modules, and wiring for the ParcelFlow hardware rig (separate from customer retail stock).
          </p>
        </div>

        <div className="flex items-center gap-2.5 w-full sm:w-auto">
          <div className="relative flex-1 sm:w-64">
            <Search className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search part, pin, or component..."
              className="w-full h-9 pl-9 pr-3 text-xs bg-white border border-zinc-300 rounded-lg text-zinc-900 focus:outline-none focus:border-teal-500"
            />
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={fetchInventory}
            icon={<RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />}
          >
            Refresh
          </Button>
        </div>
      </div>

      {/* Summary Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs">
        <div className="bg-white border border-stone-200 rounded-lg p-4">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">Tracked Components</span>
          <div className="text-2xl font-bold font-mono tabular-nums text-zinc-900 mt-1">{items.length}</div>
        </div>
        <div className="bg-white border border-stone-200 rounded-lg p-4">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">Verified Units</span>
          <div className="text-2xl font-bold font-mono tabular-nums text-emerald-700 mt-1">{confirmedUnitsTotal}</div>
        </div>
        <div className="bg-white border border-stone-200 rounded-lg p-4">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">Unconfirmed Quantities</span>
          <div className="text-2xl font-bold font-mono tabular-nums text-amber-700 mt-1">{unconfirmedCount}</div>
        </div>
        <div className="bg-white border border-stone-200 rounded-lg p-4">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">Faulty Components</span>
          <div className={`text-2xl font-bold font-mono tabular-nums mt-1 ${faultyCount > 0 ? 'text-rose-700' : 'text-zinc-900'}`}>
            {faultyCount}
          </div>
        </div>
      </div>

      {/* Category Tabs */}
      <div className="flex flex-wrap gap-2 text-xs">
        {CATEGORIES.map(cat => (
          <button
            key={cat}
            onClick={() => setSelectedCategory(cat)}
            className={`px-3 py-1.5 rounded-lg border font-semibold transition-colors cursor-pointer ${selectedCategory === cat
              ? 'bg-teal-700 text-white border-teal-700'
              : 'bg-white text-zinc-600 border-zinc-200 hover:border-zinc-300'
              }`}
          >
            {cat}
          </button>
        ))}
      </div>

      {/* Hardware Table */}
      {items.length === 0 && !isLoading ? (
        <div className="bg-white border border-stone-200 rounded-lg p-12">
          <EmptyState
            icon={<PackageCheck className="w-10 h-10 text-zinc-400 stroke-1" />}
            title="No hardware BOM records entered"
            message="Project electronics inventory has not been populated yet."
          />
        </div>
      ) : (
        <div className="bg-white border border-stone-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="border-b border-zinc-200 bg-zinc-50 text-zinc-500 font-semibold uppercase tracking-wider text-[10px]">
                  <th className="py-3 px-4">Component &amp; Model</th>
                  <th className="py-3 px-3">Category</th>
                  <th className="py-3 px-3">Verified Qty</th>
                  <th className="py-3 px-3">Spare Qty</th>
                  <th className="py-3 px-3">Status</th>
                  <th className="py-3 px-3">Location &amp; Pin Mapping</th>
                  <th className="py-3 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100">
                {filtered.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-zinc-400">
                      No hardware components match the selected filter.
                    </td>
                  </tr>
                ) : (
                  filtered.map(item => (
                    <tr key={item.id} className="hover:bg-zinc-50/60 transition-colors align-top">
                      <td className="py-3.5 px-4">
                        <div className="flex items-start gap-2.5">
                          <Cpu className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
                          <div>
                            <div className="font-bold text-zinc-900">{item.name}</div>
                            <div className="font-mono text-[11px] text-zinc-500 mt-0.5">{item.part_number}</div>
                            {item.notes && (
                              <div className="text-[11px] text-zinc-500 mt-1 max-w-md">{item.notes}</div>
                            )}
                          </div>
                        </div>
                      </td>

                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <span className="px-2 py-0.5 rounded bg-zinc-100 text-zinc-700 font-semibold border border-zinc-200 text-[11px]">
                          {item.category}
                        </span>
                      </td>

                      <td className="py-3.5 px-3 whitespace-nowrap">
                        {item.verified_quantity === null || item.verified_quantity === undefined ? (
                          <span className="inline-flex items-center gap-1 text-amber-800 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded text-[11px] font-medium">
                            <HelpCircle className="w-3 h-3" /> Quantity not confirmed
                          </span>
                        ) : (
                          <span className="font-mono font-bold text-zinc-900 bg-zinc-100 px-2 py-0.5 rounded border border-zinc-200">
                            {item.verified_quantity}
                          </span>
                        )}
                      </td>

                      <td className="py-3.5 px-3 whitespace-nowrap">
                        {item.spare_quantity === null || item.spare_quantity === undefined ? (
                          <span className="text-zinc-400 text-[11px]">Not confirmed</span>
                        ) : (
                          <span className="font-mono font-semibold text-zinc-700">{item.spare_quantity}</span>
                        )}
                      </td>

                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-semibold ${statusBadge(item.usage_status)}`}>
                          {item.usage_status === 'FAULTY' && <AlertTriangle className="w-3 h-3" />}
                          {item.usage_status === 'IN_USE' && <CheckCircle2 className="w-3 h-3" />}
                          {statusLabel(item.usage_status)}
                        </span>
                      </td>

                      <td className="py-3.5 px-3 text-[11px] text-zinc-600 max-w-xs">
                        <div className="font-medium text-zinc-800 flex items-center gap-1">
                          <MapPin className="w-3 h-3 text-teal-600 shrink-0" />
                          <span>{item.location}</span>
                        </div>
                        {item.pin_mapping && (
                          <div className="font-mono text-[10px] text-zinc-500 mt-0.5">
                            {item.pin_mapping}
                          </div>
                        )}
                      </td>

                      <td className="py-3.5 px-4 text-right whitespace-nowrap">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleOpenEdit(item)}
                          icon={<Edit className="w-3.5 h-3.5" />}
                        >
                          Update
                        </Button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Edit Hardware Inventory Modal */}
      {editingItem && (
        <Modal
          isOpen={Boolean(editingItem)}
          onClose={() => setEditingItem(null)}
          title={`Update Hardware Record — ${editingItem.name}`}
          subtitle={editingItem.part_number}
          footer={
            <>
              <Button variant="secondary" size="sm" onClick={() => setEditingItem(null)}>
                Cancel
              </Button>
              <Button variant="teal" size="sm" disabled={saving} onClick={handleSave}>
                {saving ? 'Saving...' : 'Save Changes'}
              </Button>
            </>
          }
        >
          <form onSubmit={handleSave} className="space-y-4 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="text-zinc-700 font-semibold block">Verified Quantity</label>
                <label className="flex items-center gap-2 text-[11px] text-zinc-600 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={verifiedUnknown}
                    onChange={e => setVerifiedUnknown(e.target.checked)}
                    className="rounded border-zinc-300 text-teal-600"
                  />
                  <span>Quantity not confirmed yet</span>
                </label>
                {!verifiedUnknown && (
                  <input
                    type="number"
                    min={0}
                    value={verifiedQty}
                    onChange={e => setVerifiedQty(e.target.value)}
                    className="w-full h-9 px-3 bg-white border border-zinc-300 rounded-lg font-mono font-bold text-zinc-900"
                  />
                )}
              </div>

              <div className="space-y-1.5">
                <label className="text-zinc-700 font-semibold block">Available Spare Quantity</label>
                <label className="flex items-center gap-2 text-[11px] text-zinc-600 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={spareUnknown}
                    onChange={e => setSpareUnknown(e.target.checked)}
                    className="rounded border-zinc-300 text-teal-600"
                  />
                  <span>Spare count not confirmed</span>
                </label>
                {!spareUnknown && (
                  <input
                    type="number"
                    min={0}
                    value={spareQty}
                    onChange={e => setSpareQty(e.target.value)}
                    className="w-full h-9 px-3 bg-white border border-zinc-300 rounded-lg font-mono font-bold text-zinc-900"
                  />
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1">
                <label className="text-zinc-700 font-semibold block">Availability / Usage Status</label>
                <select
                  value={usageStatus}
                  onChange={e => setUsageStatus(e.target.value as any)}
                  className="w-full h-9 px-3 bg-white border border-zinc-300 rounded-lg text-zinc-900 font-medium"
                >
                  <option value="IN_USE">In Use (Installed on Rig)</option>
                  <option value="SPARE">Available Spare</option>
                  <option value="FAULTY">Faulty (Needs Replacement)</option>
                  <option value="UNCONFIRMED">Unconfirmed</option>
                </select>
              </div>

              <div className="space-y-1">
                <label className="text-zinc-700 font-semibold block">Location</label>
                <input
                  type="text"
                  value={locationInput}
                  onChange={e => setLocationInput(e.target.value)}
                  className="w-full h-9 px-3 bg-white border border-zinc-300 rounded-lg text-zinc-900"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-zinc-700 font-semibold block">Notes</label>
              <textarea
                rows={2}
                value={notesInput}
                onChange={e => setNotesInput(e.target.value)}
                className="w-full p-2.5 bg-white border border-zinc-300 rounded-lg text-zinc-900"
              />
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
};
