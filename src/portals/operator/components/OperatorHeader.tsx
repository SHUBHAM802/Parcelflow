import React from 'react';
import { MachineState } from '../../../types';
import { PipelineSnapshot } from '../../../shared/events';
import { StatusDotPill } from '../../../shared/components/StatusDotPill';
import { ParcelFlowLogo } from '../../../shared/components/ParcelFlowLogo';
import { useAuth } from '../../../shared/store/authContext';
import { RefreshCw, LogOut } from 'lucide-react';

interface OperatorHeaderProps {
  machineState?: MachineState;
  pipelineSnapshot?: PipelineSnapshot | null;
  onRefresh?: () => void;
}

export const OperatorHeader: React.FC<OperatorHeaderProps> = ({ pipelineSnapshot, onRefresh }) => {
  const { logout } = useAuth();

  const conveyorDev = pipelineSnapshot?.devices?.find(d => d.device_id === 'conveyor-esp32');
  const armDev = pipelineSnapshot?.devices?.find(d => d.device_id === 'arm-esp32');
  const isSim = pipelineSnapshot?.mode === 'simulator';
  const isEmergency =
    pipelineSnapshot?.conveyor?.desiredState === 'STOP' &&
    pipelineSnapshot?.activeFaults?.some(f => f.type === 'ESTOP');

  const conveyorEspState = !pipelineSnapshot
    ? { state: 'unknown' as const, detail: 'Connecting' }
    : conveyorDev?.has_heartbeat
    ? { state: 'online' as const, detail: 'Connected' }
    : isSim
    ? { state: 'simulator' as const, detail: 'Simulator' }
    : { state: 'offline' as const, detail: 'Offline' };

  const armEspState = !pipelineSnapshot
    ? { state: 'unknown' as const, detail: 'Connecting' }
    : armDev?.has_heartbeat
    ? { state: 'online' as const, detail: 'Connected' }
    : isSim
    ? { state: 'simulator' as const, detail: 'Simulator' }
    : { state: 'offline' as const, detail: 'Offline' };

  const camStatus = pipelineSnapshot?.camera?.status || 'UNKNOWN';
  const cameraPill =
    camStatus === 'ACTIVE'
      ? { state: 'active' as const, detail: 'Active' }
      : camStatus === 'READY'
      ? { state: 'ready' as const, detail: 'Device Available' }
      : camStatus === 'DISCONNECTED'
      ? { state: 'disconnected' as const, detail: 'Not Connected' }
      : camStatus === 'ERROR'
      ? { state: 'error' as const, detail: 'Error' }
      : { state: 'unknown' as const, detail: 'Checking' };

  const irKnown = Boolean(pipelineSnapshot?.irSensors?.known);
  const irTriggered =
    pipelineSnapshot?.irSensors?.ir1 === 'ACTIVE' ||
    pipelineSnapshot?.irSensors?.ir2 === 'ACTIVE';
  const irPill =
    !pipelineSnapshot || !irKnown
      ? { state: 'unknown' as const, detail: 'Unknown' }
      : irTriggered
      ? {
          state: 'active' as const,
          detail: pipelineSnapshot?.irSensors?.ir2 === 'ACTIVE' ? 'IR2 Active' : 'IR1 Active'
        }
      : { state: 'clear' as const, detail: 'Clear' };

  const desiredConveyor = pipelineSnapshot?.conveyor?.desiredState;
  const speedPct = pipelineSnapshot?.conveyor?.speedPct ?? 0;
  const beltPill = !pipelineSnapshot
    ? { state: 'unknown' as const, detail: 'Unknown' }
    : isEmergency
    ? { state: 'error' as const, detail: 'E-STOP Active' }
    : desiredConveyor === 'RUN'
    ? conveyorDev?.has_heartbeat || isSim
      ? { state: 'online' as const, detail: `Run (${speedPct}%)` }
      : { state: 'warning' as const, detail: `Run Req (${speedPct}%)` }
    : desiredConveyor === 'HOLD'
    ? { state: 'warning' as const, detail: 'Hold' }
    : { state: 'offline' as const, detail: 'Stopped' };

  return (
    <header className="sticky top-0 z-40 shrink-0 bg-[#141619] border-b border-zinc-800 text-white px-4 sm:px-6 py-2.5">
      <div className="flex items-center justify-between gap-3">
        {/* Left: Brand & Portal Context */}
        <div className="flex items-center gap-3 min-w-0 shrink-0">
          <ParcelFlowLogo variant="compact" size="md" theme="dark" />
          <div className="h-5 w-px bg-zinc-800 hidden sm:block" />
          <div className="min-w-0">
            <div className="text-sm font-semibold tracking-tight flex items-center gap-2">
              <span className="truncate">Warehouse Control</span>
              <span
                className={`text-[10px] px-2 py-0.5 rounded font-mono font-semibold border ${
                  !pipelineSnapshot
                    ? 'bg-zinc-800 text-zinc-300 border-zinc-700'
                    : isSim
                    ? 'bg-amber-950/70 text-amber-300 border-amber-700/70'
                    : 'bg-teal-950/80 text-teal-300 border-teal-700/70'
                }`}
              >
                {pipelineSnapshot ? (isSim ? 'SIMULATOR' : 'LIVE HARDWARE') : 'SYNCING'}
              </span>
            </div>
          </div>
        </div>

        {/* Center: Truthful Telemetry Strip */}
        <div className="hidden lg:flex items-center gap-2 overflow-x-auto no-scrollbar">
          <StatusDotPill
            tone="dark"
            label="Conveyor ESP32"
            state={conveyorEspState.state}
            detail={conveyorEspState.detail}
          />
          <StatusDotPill
            tone="dark"
            label="Arm ESP32"
            state={armEspState.state}
            detail={armEspState.detail}
          />
          <StatusDotPill
            tone="dark"
            label="Camera"
            state={cameraPill.state}
            detail={cameraPill.detail}
          />
          <StatusDotPill
            tone="dark"
            label="IR"
            state={irPill.state}
            detail={irPill.detail}
          />
          <StatusDotPill
            tone="dark"
            label="Belt"
            state={beltPill.state}
            detail={beltPill.detail}
          />
        </div>

        {/* Right Controls */}
        <div className="flex items-center gap-2 shrink-0">
          <span className="hidden sm:inline-flex lg:hidden text-[11px] font-mono text-zinc-400 px-2 py-1 rounded bg-zinc-900 border border-zinc-800">
            {beltPill.detail} &bull; Cam: {cameraPill.detail}
          </span>
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              className="p-2 rounded-md hover:bg-zinc-800 text-zinc-300 hover:text-white transition-colors cursor-pointer"
              title="Refresh warehouse telemetry"
              aria-label="Refresh warehouse telemetry"
            >
              <RefreshCw className="w-4 h-4" />
            </button>
          )}
          <button
            type="button"
            onClick={logout}
            className="p-2 rounded-md hover:bg-zinc-800 text-zinc-400 hover:text-red-400 transition-colors cursor-pointer"
            title="Log out"
            aria-label="Log out"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </div>
    </header>
  );
};
