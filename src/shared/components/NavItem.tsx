import React from 'react';
import type { LucideIcon } from 'lucide-react';

export interface NavItemProps {
  id: string;
  label: string;
  icon: LucideIcon;
  isActive: boolean;
  onSelect: (id: string) => void;
  badge?: number | string;
  badgeVariant?: 'neutral' | 'danger' | 'accent';
  accentColor?: 'teal' | 'indigo';
}

export const NavItem: React.FC<NavItemProps> = ({
  id,
  label,
  icon: Icon,
  isActive,
  onSelect,
  badge,
  badgeVariant = 'neutral',
  accentColor = 'teal'
}) => {
  const activeContainer =
    accentColor === 'indigo'
      ? 'bg-indigo-700 text-white'
      : 'bg-teal-700 text-white';

  const hasBadge =
    badge !== undefined &&
    badge !== null &&
    badge !== '' &&
    (typeof badge === 'string' || badge > 0);

  const badgeClasses =
    badgeVariant === 'danger'
      ? 'bg-red-950/90 text-red-300 border border-red-800/80'
      : isActive
      ? 'bg-black/25 text-white border border-white/15'
      : badgeVariant === 'accent'
      ? 'bg-teal-950 text-teal-300 border border-teal-800/80'
      : 'bg-zinc-800 text-zinc-200 border border-zinc-700';

  return (
    <button
      type="button"
      onClick={() => onSelect(id)}
      aria-current={isActive ? 'page' : undefined}
      className={`group w-full h-[46px] min-h-[46px] max-h-[46px] shrink-0 flex items-center justify-between gap-3 px-3 rounded-lg text-[13px] font-medium transition-colors cursor-pointer select-none ${
        isActive
          ? activeContainer
          : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100'
      }`}
    >
      <span className="flex items-center gap-3 min-w-0">
        <Icon
          className={`w-[19px] h-[19px] shrink-0 transition-colors ${
            isActive
              ? 'text-white'
              : 'text-zinc-400 group-hover:text-zinc-200'
          }`}
          strokeWidth={1.9}
          aria-hidden="true"
        />
        <span className="truncate leading-none">{label}</span>
      </span>

      {hasBadge && (
        <span
          className={`ml-auto shrink-0 min-w-[22px] h-5 px-1.5 inline-flex items-center justify-center rounded font-mono text-[11px] font-semibold tabular-nums leading-none ${badgeClasses}`}
        >
          {badge}
        </span>
      )}
    </button>
  );
};
