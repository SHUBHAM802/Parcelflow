import React, { useState } from 'react';
import {
  LayoutDashboard,
  ShoppingBag,
  PackageCheck,
  ListOrdered,
  FileText,
  Activity,
  Sliders,
  Settings,
  Menu,
  X
} from 'lucide-react';
import { NavItem } from '../../../shared/components/NavItem';

interface AdminSidebarProps {
  activeTab: string;
  onSelectTab: (tab: string) => void;
  lowStockCount?: number;
}

export const AdminSidebar: React.FC<AdminSidebarProps> = ({
  activeTab,
  onSelectTab,
  lowStockCount = 0
}) => {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const menuItems = [
    { id: 'overview', label: 'Executive Overview', icon: LayoutDashboard },
    { id: 'catalog', label: 'Catalog Management', icon: ShoppingBag },
    {
      id: 'inventory',
      label: 'Inventory & Restock',
      icon: PackageCheck,
      badge: lowStockCount > 0 ? `${lowStockCount} low` : undefined,
      badgeVariant: 'danger' as const
    },
    { id: 'orders', label: 'Orders Master Ledger', icon: ListOrdered },
    { id: 'billing', label: 'Billing & Invoices', icon: FileText },
    { id: 'machine-analytics', label: 'Conveyor Analytics', icon: Activity },
    { id: 'destinations', label: 'Destination Bins', icon: Sliders },
    { id: 'settings', label: 'System Settings', icon: Settings }
  ];

  const activeItem = menuItems.find(m => m.id === activeTab) || menuItems[0];

  const handleSelect = (id: string) => {
    onSelectTab(id);
    setMobileMenuOpen(false);
  };

  return (
    <aside className="w-full md:w-[245px] shrink-0 bg-[#141619] text-zinc-300 border-b md:border-b-0 md:border-r border-zinc-800 flex flex-col md:h-full md:overflow-hidden">
      {/* Mobile Header Trigger (< 768px) */}
      <div className="flex md:hidden items-center justify-between px-4 py-2.5 bg-[#141619]">
        <div className="flex items-center gap-2.5 min-w-0">
          <activeItem.icon className="w-[18px] h-[18px] text-indigo-400 shrink-0" strokeWidth={1.9} />
          <span className="text-[13px] font-semibold text-white truncate">{activeItem.label}</span>
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(v => !v)}
          aria-expanded={mobileMenuOpen}
          aria-label="Toggle admin navigation"
          className="inline-flex items-center gap-1.5 px-2.5 h-8 rounded-md bg-zinc-900 border border-zinc-700 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
        >
          {mobileMenuOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
          <span>Menu</span>
        </button>
      </div>

      <div className="hidden md:block shrink-0 px-4 pt-4 pb-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 block">
          Business Operations
        </span>
      </div>

      <div
        className={`${
          mobileMenuOpen ? 'block border-t border-zinc-800/80 pb-3' : 'hidden'
        } md:block flex-1 min-h-0 overflow-y-auto px-3 py-2 md:py-1`}
      >
        <nav className="flex flex-col gap-1" aria-label="Admin console navigation">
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
              accentColor="indigo"
            />
          ))}
        </nav>
      </div>

      <div className="hidden md:block shrink-0 border-t border-zinc-800/90 px-4 py-3 text-[11px] text-zinc-400 space-y-1 bg-[#111316]">
        <div className="flex items-center justify-between gap-2">
          <span className="text-zinc-500">Tenant:</span>
          <span className="text-zinc-200 font-medium">ParcelFlow HQ</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-zinc-500">Database:</span>
          <span className="text-zinc-300 font-mono">SQLite</span>
        </div>
      </div>
    </aside>
  );
};
