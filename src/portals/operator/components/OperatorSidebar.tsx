import React, { useState } from 'react';
import {
  LayoutDashboard,
  PackageCheck,
  QrCode,
  ScanLine,
  Boxes,
  ShieldAlert,
  History,
  Menu,
  X
} from 'lucide-react';
import { NavItem } from '../../../shared/components/NavItem';

export { NavItem };

interface OperatorSidebarProps {
  activeTab: string;
  onSelectTab: (tab: string) => void;
  badgeCounts?: {
    packing?: number;
    labels?: number;
    alerts?: number;
  };
}

export const OperatorSidebar: React.FC<OperatorSidebarProps> = ({
  activeTab,
  onSelectTab,
  badgeCounts
}) => {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const counts = badgeCounts || {};

  const menuItems = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    {
      id: 'labels',
      label: 'Label Studio',
      icon: QrCode,
      badge: counts.labels,
      badgeVariant: 'accent' as const
    },
    {
      id: 'conveyor',
      label: 'Conveyor & Camera',
      icon: ScanLine
    },
    { id: 'inventory', label: 'Floor Inventory', icon: Boxes },
    {
      id: 'alerts',
      label: 'System Alerts',
      icon: ShieldAlert,
      badge: counts.alerts,
      badgeVariant: 'danger' as const
    },
    { id: 'logs', label: 'Audit Logs', icon: History }
  ];

  const activeItem = menuItems.find(m => m.id === activeTab) || menuItems[0];

  const handleSelect = (id: string) => {
    onSelectTab(id);
    setMobileMenuOpen(false);
  };

  return (
    <aside className="w-full md:w-[245px] shrink-0 bg-[#141619] text-zinc-300 border-b md:border-b-0 md:border-r border-zinc-800 flex flex-col md:h-full md:overflow-hidden">
      {/* Mobile Compact Header Trigger (< 768px) */}
      <div className="flex md:hidden items-center justify-between px-4 py-2.5 bg-[#141619]">
        <div className="flex items-center gap-2.5 min-w-0">
          <activeItem.icon className="w-[18px] h-[18px] text-teal-400 shrink-0" strokeWidth={1.9} />
          <span className="text-[13px] font-semibold text-white truncate">{activeItem.label}</span>
          {activeItem.badge !== undefined && activeItem.badge > 0 && (
            <span className="px-1.5 py-0.5 rounded bg-zinc-800 border border-zinc-700 text-[11px] font-mono text-zinc-200">
              {activeItem.badge}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(v => !v)}
          aria-expanded={mobileMenuOpen}
          aria-label="Toggle warehouse navigation"
          className="inline-flex items-center gap-1.5 px-2.5 h-8 rounded-md bg-zinc-900 border border-zinc-700 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
        >
          {mobileMenuOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
          <span>Stations</span>
        </button>
      </div>

      {/* Desktop Top Section Heading */}
      <div className="hidden md:block shrink-0 px-4 pt-4 pb-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 block">
          Warehouse Operations
        </span>
      </div>

      {/* Navigation Region — Fixed height items, top-aligned, scrollable if tall */}
      <div
        className={`${
          mobileMenuOpen ? 'block border-t border-zinc-800/80 pb-3' : 'hidden'
        } md:block flex-1 min-h-0 overflow-y-auto px-3 py-2 md:py-1`}
      >
        <nav className="flex flex-col gap-1" aria-label="Operator portal stations">
          {menuItems.map(item => (
            <NavItem
              key={item.id}
              id={item.id}
              label={item.label}
              icon={item.icon}
              isActive={activeTab === item.id}
              onSelect={handleSelect}
              badge={item.badge}
              badgeVariant={item.badgeVariant || 'neutral'}
              accentColor="teal"
            />
          ))}
        </nav>
      </div>

      {/* Bottom Canonical Routing Reference (Pinned cleanly at bottom on Desktop) */}
      <div className="hidden md:block shrink-0 border-t border-zinc-800/90 px-4 py-3 text-[11px] text-zinc-400 space-y-1 bg-[#111316]">
        <div className="flex items-center justify-between gap-2">
          <span className="text-zinc-500">QR Hubs:</span>
          <span className="font-mono text-zinc-200 font-medium">MH &bull; PN &bull; DEL</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-zinc-500">Reject Bin:</span>
          <span className="font-mono text-rose-400 font-medium">Bin 4 (Disposal)</span>
        </div>
      </div>
    </aside>
  );
};
