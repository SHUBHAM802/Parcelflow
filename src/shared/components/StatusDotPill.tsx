import React from 'react';

export interface StatusDotPillProps {
  label: string;
  state:
    | 'online'
    | 'offline'
    | 'warning'
    | 'active'
    | 'busy'
    | 'ready'
    | 'idle'
    | 'unknown'
    | 'disconnected'
    | 'error'
    | 'clear'
    | 'simulator';
  detail?: string;
  tone?: 'light' | 'dark';
  className?: string;
}

export const StatusDotPill: React.FC<StatusDotPillProps> = ({
  label,
  state,
  detail,
  tone = 'light',
  className = ''
}) => {
  const s = state.toLowerCase();
  const isHealthy = ['online', 'active', 'ready'].includes(s);
  const isWarning = ['busy', 'warning', 'idle', 'simulator'].includes(s);
  const isNeutral = ['unknown', 'clear'].includes(s);

  const dotColor = isHealthy
    ? 'bg-emerald-500'
    : isWarning
    ? 'bg-amber-500'
    : isNeutral
    ? 'bg-zinc-400'
    : 'bg-red-500';

  const badgeBg =
    tone === 'dark'
      ? isHealthy
        ? 'bg-zinc-800/90 border-emerald-700/60 text-zinc-100'
        : isWarning
        ? 'bg-zinc-800/90 border-amber-700/60 text-amber-100'
        : isNeutral
        ? 'bg-zinc-800/90 border-zinc-700 text-zinc-200'
        : 'bg-red-950/60 border-red-800/70 text-red-100'
      : isHealthy
      ? 'bg-emerald-50 border-emerald-200 text-zinc-900'
      : isWarning
      ? 'bg-amber-50 border-amber-200 text-zinc-900'
      : isNeutral
      ? 'bg-stone-100 border-stone-200 text-zinc-700'
      : 'bg-red-50 border-red-200 text-red-900';

  const labelColor = tone === 'dark' ? 'text-zinc-400' : 'text-zinc-500';

  return (
    <div
      className={`inline-flex items-center gap-2 px-2.5 py-1 rounded-md border text-xs font-medium whitespace-nowrap shrink-0 ${badgeBg} ${className}`}
      title={`${label}: ${state.toUpperCase()}${detail ? ` (${detail})` : ''}`}
    >
      <span className={`w-2 h-2 rounded-full shrink-0 ${dotColor}`} />
      <span className={`font-medium ${labelColor}`}>{label}:</span>
      <span className="font-semibold tabular-nums">{detail || state}</span>
    </div>
  );
};
