import crypto from 'crypto';
import { query, queryOne, run, transaction } from '../db';
import { getConfig } from '../config';
import { transitionOrderStatus } from '../orderStateMachine';
import { Server as SocketIOServer } from 'socket.io';
import { Bin, HardwareCommand, ParcelProgressReport, ParcelProgressStep, PipelineFault, ScanEvent } from '../../types';
import { CameraStatusSnapshot, DeviceHeartbeatRecord, LatestPipelineActivity, PipelineSnapshot } from '../../shared/events';
import { machineState } from '../hardware-simulator';
import { createSystemAlert, nowSqlUtc, recordAudit, resolveAlertsByDedupeKey } from './auditService';
import { DISPOSAL_BIN, getCanonicalBinById } from '../../shared/bins';

// In-memory state tracking for sensors, sequence numbers, camera, and debouncing
const lastIrEvents: Record<string, { state: string; ts: number; seq: number }> = {};
let currentIr1State: 'IDLE' | 'ACTIVE' = 'IDLE';
let currentIr2State: 'IDLE' | 'ACTIVE' = 'IDLE';
let activeScanTimeoutTimer: NodeJS.Timeout | null = null;
let scanTimeoutPending = false;
let lastBoxConfirmedAtMs = 0;
let cameraState: CameraStatusSnapshot = {
  status: 'UNKNOWN',
  error: null,
  deviceLabel: null,
  updatedAt: null
};

export function getCameraStatus(): CameraStatusSnapshot {
  return { ...cameraState };
}

export function updateCameraStatus(
  input: Partial<CameraStatusSnapshot> & { status: CameraStatusSnapshot['status']; actor?: string },
  io?: SocketIOServer | null
): CameraStatusSnapshot {
  const now = nowSqlUtc();
  const prevStatus = cameraState.status;
  cameraState = {
    status: input.status,
    error: input.error ?? null,
    deviceLabel: input.deviceLabel ?? cameraState.deviceLabel ?? null,
    updatedAt: now
  };

  if (input.status === 'DISCONNECTED' || input.status === 'ERROR') {
    if (prevStatus !== input.status || input.error) {
      createSystemAlert({
        type: 'CAMERA_DISCONNECTED',
        severity: 'critical',
        message: input.error || 'Inspection camera disconnected or inaccessible',
        dedupeKey: 'camera-disconnected',
        io
      });
      recordAudit({
        eventType: 'CAMERA_DISCONNECTED',
        actor: input.actor || 'operator-camera',
        source: 'browser_camera',
        details: input.error || `Camera reported ${input.status}`
      });
    }
  } else if (input.status === 'READY' || input.status === 'ACTIVE') {
    resolveAlertsByDedupeKey('camera-disconnected', input.actor || 'operator-camera');
  }

  io?.emit('pipeline:state', getPipelineSnapshot());
  return { ...cameraState };
}

function getOrderProductSummary(orderId?: string | null): { summary: string | null; itemCount: number; primarySku: string | null } {
  if (!orderId) return { summary: null, itemCount: 0, primarySku: null };
  const rows = query<{ name: string; quantity: number; sku: string | null }>(
    `SELECT p.name, oi.quantity, COALESCE(p.sku, 'PF-SKU-' || UPPER(REPLACE(p.id, 'prod-', ''))) as sku
     FROM order_items oi
     JOIN products p ON oi.product_id = p.id
     WHERE oi.order_id = ?
     ORDER BY oi.id ASC`,
    [orderId]
  );
  if (!rows || rows.length === 0) return { summary: null, itemCount: 0, primarySku: null };
  const totalQty = rows.reduce((acc, r) => acc + (r.quantity || 1), 0);
  const primarySku = rows[0].sku || null;
  if (rows.length === 1) {
    return { summary: `${rows[0].name} (×${rows[0].quantity})`, itemCount: totalQty, primarySku };
  }
  return {
    summary: `${rows[0].name} (×${rows[0].quantity}) + ${rows.length - 1} more`,
    itemCount: totalQty,
    primarySku
  };
}

function formatRoutingStateLabel(
  cmdStatus?: string | null,
  parcelStatus?: string | null,
  result?: string | null,
  destination?: string | null,
  bridgeOnline: boolean = true,
  failureReason?: string | null
): string {
  const dest = destination || 'Bin';
  if (cmdStatus === 'DONE' || parcelStatus === 'SORTED') {
    return `Placement Complete — Placed in ${dest}`;
  }
  if (cmdStatus === 'FAILED' || cmdStatus === 'EXPIRED' || parcelStatus === 'FAILED') {
    return failureReason ? `Routing Error: ${failureReason}` : 'Command Not Acknowledged / Routing Error';
  }
  if (cmdStatus === 'ACKED' || parcelStatus === 'SORTING') {
    return 'Arm Controller Acknowledged';
  }
  if (cmdStatus === 'SENT') {
    return 'Command Sent to Arm ESP32 (Awaiting Acknowledgement)';
  }
  if (cmdStatus === 'RELEASED') {
    return 'Released to Arm ESP32';
  }
  if (cmdStatus === 'QUEUED') {
    return 'Command Sent to Conveyor ESP32 (Moving to Pick Point)';
  }
  if (!bridgeOnline && (result === 'ACCEPTED' || result === 'DISPOSABLE_FALLBACK')) {
    return 'Hardware Bridge Offline — Command Not Dispatched';
  }
  if (result === 'DISPOSABLE_FALLBACK') {
    return 'Classified for Disposal (Bin 4)';
  }
  if (result && result !== 'ACCEPTED' && result !== 'DUPLICATE') {
    return 'Scan Rejected — No Arm Command Sent';
  }
  if (result === 'DUPLICATE') {
    return 'Duplicate Scan Ignored';
  }
  return 'Waiting for Parcel Confirmation';
}

export function parseUtcSqlTimestamp(ts?: string | null): number {
  if (!ts) return 0;
  const iso = ts.includes('T') || ts.endsWith('Z') ? ts : `${ts.replace(' ', 'T')}Z`;
  const parsed = new Date(iso).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

export function isArmBridgeOnline(): boolean {
  const cfg = getConfig();
  if (cfg.HARDWARE_MODE === 'simulator') return true;
  const found = queryOne<{ last_seen_at: string }>(
    "SELECT last_seen_at FROM device_heartbeats WHERE device_id = 'arm-esp32'"
  );
  if (!found?.last_seen_at) return false;
  const lastSeenMs = parseUtcSqlTimestamp(found.last_seen_at);
  return lastSeenMs > 0 && Date.now() - lastSeenMs < cfg.HEARTBEAT_TIMEOUT_MS;
}

export function hasConfirmedBoxAtStation(): boolean {
  const cfg = getConfig();
  const recentWindowMs = Math.max(cfg.SCAN_TIMEOUT_MS + 10000, 20000);
  return (
    currentIr1State === 'ACTIVE' ||
    currentIr2State === 'ACTIVE' ||
    scanTimeoutPending ||
    (lastBoxConfirmedAtMs > 0 && Date.now() - lastBoxConfirmedAtMs < recentWindowMs)
  );
}

export function clearScanTimeoutTimer() {
  if (activeScanTimeoutTimer) {
    clearTimeout(activeScanTimeoutTimer);
    activeScanTimeoutTimer = null;
  }
  scanTimeoutPending = false;
  lastBoxConfirmedAtMs = 0;
}

export function handleScanTimeout(io?: SocketIOServer | null) {
  const boxPresent = hasConfirmedBoxAtStation();
  clearScanTimeoutTimer();
  const cfg = getConfig();
  const now = nowSqlUtc();
  const faultId = `fault-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const camDisconnected = cameraState.status === 'DISCONNECTED' || cameraState.status === 'ERROR';

  if (camDisconnected) {
    run(
      "INSERT INTO pipeline_faults (id, type, detail, created_at) VALUES (?, 'SCAN_TIMEOUT', ?, ?)",
      [faultId, 'Camera disconnected during IR1 scan window — automatic Disposal inhibited', now]
    );
    setDesiredConveyor('HOLD', 'Camera disconnected during scan window', io);
    createSystemAlert({
      type: 'CAMERA_DISCONNECTED',
      severity: 'critical',
      message: 'Box triggered IR1 while inspection camera is disconnected. Reconnect camera before sorting.',
      dedupeKey: 'camera-disconnected',
      io
    });
    recordAudit({
      eventType: 'HARDWARE_ERROR',
      actor: 'conveyor-sensor',
      source: 'IR1',
      details: 'Scan window skipped due to disconnected camera (no auto-disposal)'
    });
    io?.emit('fault:created', {
      id: faultId,
      type: 'SCAN_TIMEOUT',
      parcel_id: null,
      detail: 'Camera disconnected during scan window',
      created_at: now,
      acked_at: null,
      acked_by: null
    });
    return { success: true, faultId, policy: 'stop', cameraDisconnected: true };
  }

  run(
    "INSERT INTO pipeline_faults (id, type, detail, created_at) VALUES (?, 'SCAN_TIMEOUT', ?, ?)",
    [faultId, `Optical scan timeout: no valid QR barcode detected within ${cfg.SCAN_TIMEOUT_MS}ms`, now]
  );

  if (cfg.SCAN_REJECT_POLICY === 'stop') {
    setDesiredConveyor('HOLD', 'Scan timeout — conveyor stopped by reject policy', io);
    if (boxPresent) {
      createSystemAlert({
        type: 'DISPOSAL_DETECTED',
        severity: 'warning',
        message: 'Box entered IR1 scan window without valid QR — conveyor held for Disposal or manual inspection',
        dedupeKey: `scan-timeout-hold-${now.slice(0, 16)}`,
        io
      });
    }
  } else {
    if (boxPresent) {
      const bridgeOnline = isArmBridgeOnline();
      const disposalId = `disp-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const binRow = queryOne<{ servo_preset_json: string }>("SELECT servo_preset_json FROM bins WHERE id = ?", [DISPOSAL_BIN.binId]);
      const servoPreset = binRow?.servo_preset_json ? JSON.parse(binRow.servo_preset_json) : DISPOSAL_BIN.defaultServoPreset;

      run(
        `INSERT INTO disposal_events (id, order_id, parcel_id, bin_id, source, reason, created_at)
         VALUES (?, NULL, NULL, ?, 'CONVEYOR_NO_QR', ?, ?)`,
        [disposalId, DISPOSAL_BIN.binId, `Scan timeout after IR1 box trigger (${cfg.SCAN_TIMEOUT_MS}ms)`, now]
      );
      run("UPDATE bins SET parcel_count = parcel_count + 1, updated_at = ? WHERE id = ?", [now, DISPOSAL_BIN.binId]);

      if (bridgeOnline) {
        const cmdId = crypto.randomUUID();
        const expiresAt = new Date(Date.now() + cfg.ARM_COMPLETE_TIMEOUT_MS + 30000).toISOString();
        run(
          `INSERT INTO hardware_commands (id, device_id, type, parcel_id, bin_id, payload_json, status, idempotency_key, expires_at, created_at, updated_at)
           VALUES (?, 'arm-esp32', 'SORT_TO_BIN', NULL, ?, ?, 'QUEUED', ?, ?, ?, ?)`,
          [
            cmdId,
            DISPOSAL_BIN.binId,
            JSON.stringify({
              routeCode: 'DISPOSAL',
              binNumber: DISPOSAL_BIN.binNumber,
              binLabel: DISPOSAL_BIN.displayName,
              isDisposable: true,
              disposalCounted: true,
              servoPreset
            }),
            `sort-disp-${disposalId}`,
            expiresAt,
            now,
            now
          ]
        );
      }

      const scanEvtId = `scan-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      run(
        `INSERT INTO scan_events (id, parcel_id, raw_payload, source, result, reason, operator_id, device_id, decode_ms, created_at)
         VALUES (?, NULL, '', 'browser_camera', 'DISPOSABLE_FALLBACK', ?, 'conveyor-sensor', 'conveyor-esp32', ?, ?)`,
        [scanEvtId, `NO_QR: Scan timeout after IR1 box trigger (${cfg.SCAN_TIMEOUT_MS}ms)`, cfg.SCAN_TIMEOUT_MS, now]
      );

      createSystemAlert({
        type: 'DISPOSAL_DETECTED',
        severity: 'warning',
        message: 'Unlabelled physical box routed to Disposal (Bin 4) after IR1 scan window timeout',
        metadata: { disposalId, source: 'CONVEYOR_NO_QR' },
        io
      });
      recordAudit({
        eventType: 'DISPOSAL_RECORDED',
        actor: 'conveyor-sensor',
        source: 'CONVEYOR_NO_QR',
        binCode: 'DISPOSAL',
        details: `Physical box routed to Disposal (Bin 4) after IR1 scan window expiry (${cfg.SCAN_TIMEOUT_MS}ms)`
      });
      io?.emit('scan:result', {
        result: 'DISPOSABLE_FALLBACK',
        bin: { number: DISPOSAL_BIN.binNumber, label: DISPOSAL_BIN.displayName, category: 'Disposal', routeCode: 'DISPOSAL' },
        source: 'IR1_TIMEOUT',
        bridgeOnline,
        timestamp: now
      });
      io?.emit('disposal:recorded', {
        id: disposalId,
        orderId: null,
        parcelId: null,
        productSummary: null,
        bin: { number: DISPOSAL_BIN.binNumber, label: DISPOSAL_BIN.displayName },
        source: 'CONVEYOR_NO_QR',
        reason: 'IR1 scan window expired with no valid QR',
        timestamp: now
      });
    }
    setDesiredConveyor('RUN', 'Scan timeout — conveyor resumed by reject policy', io);
  }

  if (io) {
    io.emit('fault:created', {
      id: faultId,
      type: 'SCAN_TIMEOUT',
      parcel_id: null,
      detail: `Optical scan timeout (${cfg.SCAN_REJECT_POLICY})`,
      created_at: now,
      acked_at: null,
      acked_by: null
    });
  }

  return { success: true, faultId, policy: cfg.SCAN_REJECT_POLICY };
}

export function resetIrSensorHistory() {
  clearScanTimeoutTimer();
  currentIr1State = 'IDLE';
  currentIr2State = 'IDLE';
  cameraState = { status: 'UNKNOWN', error: null, deviceLabel: null, updatedAt: null };
  for (const k of Object.keys(lastIrEvents)) {
    delete lastIrEvents[k];
  }
}

export interface HeartbeatPayload {
  deviceId: string;
  firmware?: string;
  rssi?: number;
  state?: {
    conveyor?: string;
    ir1?: string;
    ir2?: string;
    arm?: string;
  };
}

export interface IrEventPayload {
  deviceId: string;
  sensorId: 'IR1' | 'IR2';
  state: 'TRIGGERED' | 'CLEAR';
  seq: number;
  ts?: number;
}

/**
 * Handle incoming ESP32 heartbeat. Upserts device_heartbeats table.
 */
export function recordHeartbeat(payload: HeartbeatPayload, io?: SocketIOServer | null) {
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const stateJson = payload.state ? JSON.stringify(payload.state) : null;

  if (payload.deviceId === 'conveyor-esp32' && payload.state) {
    if (payload.state.ir1 === 'TRIGGERED' || payload.state.ir1 === 'CLEAR') {
      currentIr1State = payload.state.ir1 === 'TRIGGERED' ? 'ACTIVE' : 'IDLE';
    }
    if (payload.state.ir2 === 'TRIGGERED' || payload.state.ir2 === 'CLEAR') {
      currentIr2State = payload.state.ir2 === 'TRIGGERED' ? 'ACTIVE' : 'IDLE';
    }
  }

  run(
    `INSERT INTO device_heartbeats (device_id, last_seen_at, firmware, rssi, state_json)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(device_id) DO UPDATE SET
       last_seen_at = excluded.last_seen_at,
       firmware = COALESCE(excluded.firmware, device_heartbeats.firmware),
       rssi = COALESCE(excluded.rssi, device_heartbeats.rssi),
       state_json = COALESCE(excluded.state_json, device_heartbeats.state_json)`,
    [payload.deviceId, now, payload.firmware || null, payload.rssi ?? null, stateJson]
  );

  if (io) {
    io.emit('device:heartbeat', {
      deviceId: payload.deviceId,
      firmware: payload.firmware,
      rssi: payload.rssi,
      state: payload.state,
      timestamp: now
    });
  }

  return { success: true, timestamp: now };
}

/**
 * Handle IR sensor event from ESP32 conveyor controller.
 * Implements debouncing, sequence tracking, and FIFO parcel matching.
 */
export function handleIrEvent(payload: IrEventPayload, io?: SocketIOServer | null) {
  const cfg = getConfig();
  const nowMs = Date.now();
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const key = `${payload.deviceId}:${payload.sensorId}`;

  // Check debounce and sequence
  const last = lastIrEvents[key];
  if (last) {
    // Ignore sequence number lower than last seen
    if (payload.seq <= last.seq && (nowMs - last.ts < 10000)) {
      return { success: true, ignored: true, reason: 'Duplicate or old sequence number' };
    }
    // Ignore repeated TRIGGERED within debounce window
    if (payload.state === 'TRIGGERED' && last.state === 'TRIGGERED' && (nowMs - last.ts < cfg.IR_DEBOUNCE_MS)) {
      return { success: true, ignored: true, reason: 'Debounce window active' };
    }
  }

  lastIrEvents[key] = { state: payload.state, ts: nowMs, seq: payload.seq };

  // Update in-memory visual sensor state
  if (payload.sensorId === 'IR1') {
    currentIr1State = payload.state === 'TRIGGERED' ? 'ACTIVE' : 'IDLE';
  } else if (payload.sensorId === 'IR2') {
    currentIr2State = payload.state === 'TRIGGERED' ? 'ACTIVE' : 'IDLE';
  }

  // Handle sensor logic
  if (payload.sensorId === 'IR1') {
    if (payload.state === 'TRIGGERED') {
      clearScanTimeoutTimer();
      scanTimeoutPending = true;
      lastBoxConfirmedAtMs = nowMs;

      if (cfg.SCAN_MODE === 'stop_and_scan') {
        // Stop belt to allow clean scan without motion blur
        setDesiredConveyor('HOLD', 'IR1 triggered (stop_and_scan window opened)', io);
      }

      activeScanTimeoutTimer = setTimeout(() => {
        if (scanTimeoutPending) {
          handleScanTimeout(io);
        }
      }, cfg.SCAN_TIMEOUT_MS);

      // Correlate with active parcel on conveyor without prematurely marking it dispatched or sorted
      const activeParcel = queryOne<{ id: string; order_id: string; order_status: string }>(
        `SELECT p.id, p.order_id, o.status as order_status
         FROM parcels p
         JOIN orders o ON p.order_id = o.id
         WHERE o.status IN ('ON_CONVEYOR', 'CONVEYOR_READY', 'CONVEYOR_QUEUED')
         ORDER BY p.updated_at DESC
         LIMIT 1`
      );

      if (activeParcel && activeParcel.order_status === 'ON_CONVEYOR') {
        transitionOrderStatus(activeParcel.order_id, 'IR1_DETECTED', 'Parcel detected at IR1 conveyor infeed checkpoint', io, true);
      }

      recordAudit({
        eventType: 'PARCEL_DETECTED',
        actor: payload.deviceId,
        source: 'IR1',
        orderId: activeParcel?.order_id || null,
        details: activeParcel
          ? `Parcel ${activeParcel.id} (${activeParcel.order_id}) detected at IR1 camera scan zone`
          : 'Parcel detected at IR1 camera scan zone'
      });

      if (io) {
        io.emit('sensor:triggered', {
          sensorId: 'IR1',
          orderId: activeParcel?.order_id,
          parcelId: activeParcel?.id
        });
        io.emit('pipeline:state', getPipelineSnapshot());
      }
    } else if (io) {
      io.emit('pipeline:state', getPipelineSnapshot());
    }
    return { success: true };
  }

  if (payload.sensorId === 'IR2') {
    if (payload.state === 'CLEAR') {
      if (io) io.emit('pipeline:state', getPipelineSnapshot());
      return { success: true };
    }
    lastBoxConfirmedAtMs = nowMs;

    // IR2 TRIGGERED at pick point — Find oldest SCANNED parcel (FIFO)
    const ir2Result = transaction(() => {
      const parcel = queryOne<{ id: string; order_id: string; scanned_at: string; assigned_bin_id: string }>(
        "SELECT id, order_id, scanned_at, assigned_bin_id FROM parcels WHERE status = 'SCANNED' ORDER BY scanned_at ASC LIMIT 1"
      );

      if (!parcel) {
        // Also check for an unlabelled/rejected physical box queued for Disposal (Bin 4)
        const queuedDisposal = queryOne<{ id: string; parcel_id: string | null }>(
          "SELECT id, parcel_id FROM hardware_commands WHERE device_id = 'arm-esp32' AND status = 'QUEUED' AND bin_id = 'bin-4' ORDER BY created_at ASC LIMIT 1"
        );
        if (queuedDisposal) {
          run("UPDATE hardware_commands SET status = 'RELEASED', updated_at = ? WHERE id = ?", [now, queuedDisposal.id]);
          setDesiredConveyor('HOLD', 'Disposal parcel at IR2 pick point — arm sorting', io);
          recordAudit({
            eventType: 'PARCEL_DETECTED',
            actor: payload.deviceId,
            source: 'IR2',
            binCode: 'DISPOSAL',
            details: 'Unlabelled/rejected parcel reached IR2 pick point; released Disposal (Bin 4) arm command'
          });
          if (io) {
            io.emit('sensor:triggered', { sensorId: 'IR2', parcelId: queuedDisposal.parcel_id || undefined });
            io.emit('parcel:at_pick_point', { parcelId: queuedDisposal.parcel_id || 'DISPOSAL-BOX', orderId: '' });
          }
          return { success: true, disposalCommandId: queuedDisposal.id, parcelId: queuedDisposal.parcel_id };
        }

        // UNEXPECTED OBJECT at pick point without matching scanned parcel!
        const faultId = `fault-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        run(
          "INSERT INTO pipeline_faults (id, type, detail, created_at) VALUES (?, 'UNEXPECTED_OBJECT', ?, ?)",
          [faultId, 'Object detected at pick point (IR2) with no preceding valid scan', now]
        );
        setDesiredConveyor('HOLD', 'Unexpected object at pick point', io);
        createSystemAlert({
          type: 'DISPOSAL_DETECTED',
          severity: 'warning',
          message: 'Unscanned physical parcel detected at IR2 pick station — confirm Disposal (Bin 4)',
          dedupeKey: `ir2-unexpected-${now.slice(0, 16)}`,
          io
        });
        recordAudit({
          eventType: 'HARDWARE_ERROR',
          actor: payload.deviceId,
          source: 'IR2',
          details: 'Unexpected object detected at IR2 pick point with no prior valid scan'
        });

        if (io) {
          io.emit('fault:created', {
            id: faultId,
            type: 'UNEXPECTED_OBJECT',
            parcel_id: null,
            detail: 'Object detected at pick point with no valid scan in flight',
            created_at: now,
            acked_at: null,
            acked_by: null
          });
          io.emit('sensor:triggered', { sensorId: 'IR2' });
        }

        return { success: false, fault: 'UNEXPECTED_OBJECT', message: 'Unexpected object detected at pick point' };
      }

      // MATCH FOUND: Parcel reached pick point
      run("UPDATE parcels SET status = 'AT_PICK_POINT', at_pick_point_at = ?, updated_at = ? WHERE id = ?", [now, now, parcel.id]);

      // Transition order status to DETECTED
      transitionOrderStatus(parcel.order_id, 'DETECTED', 'Detected by IR2 at automated pick point', io, true);

      // Release the queued SORT_TO_BIN command to the arm
      run(
        "UPDATE hardware_commands SET status = 'RELEASED', updated_at = ? WHERE parcel_id = ? AND status = 'QUEUED'",
        [now, parcel.id]
      );

      // Hold conveyor while robotic arm picks the parcel
      setDesiredConveyor('HOLD', 'Parcel at pick point — arm sorting', io);
      recordAudit({
        eventType: 'PARCEL_DETECTED',
        actor: payload.deviceId,
        source: 'IR2',
        orderId: parcel.order_id,
        details: `Parcel ${parcel.id} (Order ${parcel.order_id}) arrived at IR2 pick point`
      });

      if (io) {
        io.emit('sensor:triggered', { sensorId: 'IR2', orderId: parcel.order_id, parcelId: parcel.id });
        io.emit('parcel:at_pick_point', { parcelId: parcel.id, orderId: parcel.order_id });
      }

      return { success: true, parcelId: parcel.id, orderId: parcel.order_id };
    });
    if (io) io.emit('pipeline:state', getPipelineSnapshot());
    return ir2Result;
  }

  return { success: true };
}

/**
 * Get current desired conveyor state and revision.
 */
export function getDesiredConveyorState() {
  const desired = queryOne<{ value: string }>("SELECT value FROM pipeline_state WHERE key = 'conveyor_desired'")?.value || 'RUN';
  const rev = Number(queryOne<{ value: string }>("SELECT value FROM pipeline_state WHERE key = 'conveyor_revision'")?.value || 1);
  const configuredSpeed = Number(queryOne<{ value: string }>("SELECT value FROM pipeline_state WHERE key = 'conveyor_speed_pct'")?.value || 100);
  const clampedSpeed = Math.max(0, Math.min(100, Number.isFinite(configuredSpeed) ? configuredSpeed : 100));
  return {
    state: desired as 'RUN' | 'HOLD' | 'STOP',
    speedPct: desired === 'RUN' ? clampedSpeed : 0,
    revision: rev
  };
}

export function setConveyorSpeedPct(speedPct: number, io?: SocketIOServer | null) {
  const now = nowSqlUtc();
  const clamped = Math.max(0, Math.min(100, Math.round(Number(speedPct) || 0)));
  run(
    "INSERT INTO pipeline_state (key, value, updated_at) VALUES ('conveyor_speed_pct', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    [String(clamped), now]
  );
  run("UPDATE pipeline_state SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = ? WHERE key = 'conveyor_revision'", [now]);
  const state = getDesiredConveyorState();
  io?.emit('conveyor:desired', state);
  io?.emit('pipeline:state', getPipelineSnapshot());
  return state;
}

/**
 * Set desired conveyor state and increment revision.
 */
export function setDesiredConveyor(state: 'RUN' | 'HOLD' | 'STOP', reason?: string, io?: SocketIOServer | null) {
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  run("UPDATE pipeline_state SET value = ?, updated_at = ? WHERE key = 'conveyor_desired'", [state, now]);
  run("UPDATE pipeline_state SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = ? WHERE key = 'conveyor_revision'", [now]);

  // Update simulator machineState for consistency
  if (state === 'STOP') {
    machineState.conveyor = 'STOPPED';
    machineState.motorRpm = 0;
  } else if (state === 'HOLD') {
    machineState.conveyor = 'PAUSED';
    machineState.motorRpm = 0;
  } else if (state === 'RUN') {
    machineState.conveyor = 'RUNNING';
    machineState.motorRpm = 120;
  }

  const { speedPct, revision } = getDesiredConveyorState();
  if (io) {
    io.emit('conveyor:desired', { state, speedPct, revision });
    io.emit('machine:status', machineState);
  }
}

/**
 * Fetch the next command ready for a device (e.g. arm-esp32) and mark it SENT.
 */
export function getNextCommandForDevice(deviceId: string) {
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  return transaction(() => {
    const cmd = queryOne<{
      id: string; device_id: string; type: string; parcel_id: string; bin_id: string; payload_json: string;
    }>(
      "SELECT id, device_id, type, parcel_id, bin_id, payload_json FROM hardware_commands WHERE device_id = ? AND status = 'RELEASED' ORDER BY created_at ASC LIMIT 1",
      [deviceId]
    );

    if (!cmd) return null;

    // Mark as SENT
    run("UPDATE hardware_commands SET status = 'SENT', attempts = attempts + 1, updated_at = ? WHERE id = ?", [now, cmd.id]);

    let bin = null;
    let servoPreset = null;
    if (cmd.bin_id) {
      const b = queryOne<{ bin_number: number; label: string; servo_preset_json: string }>(
        "SELECT bin_number, label, servo_preset_json FROM bins WHERE id = ?", [cmd.bin_id]
      );
      if (b) {
        bin = { number: b.bin_number, label: b.label };
        try { servoPreset = JSON.parse(b.servo_preset_json); } catch {}
      }
    }

    let orderId: string | null = null;
    if (cmd.parcel_id) {
      const p = queryOne<{ order_id: string }>("SELECT order_id FROM parcels WHERE id = ?", [cmd.parcel_id]);
      if (p) orderId = p.order_id;
    }

    if (cmd.type === 'SORT_TO_BIN') {
      recordAudit({
        eventType: 'ROUTE_COMMAND_SENT',
        actor: deviceId,
        source: 'hardware_bridge',
        orderId,
        binCode: bin?.label?.toUpperCase() || cmd.bin_id || null,
        details: `Sent arm placement command to ${bin?.label || cmd.bin_id || 'target bin'}`
      });
    }

    return {
      commandId: cmd.id,
      type: cmd.type,
      parcelId: cmd.parcel_id,
      orderId,
      bin,
      servoPreset,
      expiresAt: new Date(Date.now() + 20000).toISOString()
    };
  });
}

/**
 * Device acknowledges command receipt.
 */
export function acknowledgeCommand(commandId: string, io?: SocketIOServer | null) {
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  return transaction(() => {
    const cmd = queryOne<{ id: string; parcel_id: string; bin_id: string | null; status: string }>("SELECT id, parcel_id, bin_id, status FROM hardware_commands WHERE id = ?", [commandId]);
    if (!cmd) return { success: false, error: 'Command not found' };
    if (cmd.status === 'ACKED') {
      return { success: false, error: 'Command already acknowledged' };
    }
    if (cmd.status === 'DONE') {
      return { success: false, error: 'Command already completed' };
    }
    if (cmd.status === 'FAILED') {
      return { success: false, error: 'Command already failed' };
    }

    run("UPDATE hardware_commands SET status = 'ACKED', updated_at = ? WHERE id = ?", [now, commandId]);

    let orderId: string | null = null;
    if (cmd.parcel_id) {
      run("UPDATE parcels SET status = 'SORTING', updated_at = ? WHERE id = ?", [now, cmd.parcel_id]);
      const p = queryOne<{ order_id: string }>("SELECT order_id FROM parcels WHERE id = ?", [cmd.parcel_id]);
      if (p) {
        orderId = p.order_id;
        transitionOrderStatus(p.order_id, 'SORTING', 'ESP32 arm sorting parcel to bin', io, true);
      }
    }

    const canonical = getCanonicalBinById(cmd.bin_id);
    recordAudit({
      eventType: 'ESP32_ACK_RECEIVED',
      actor: 'arm-esp32',
      source: 'hardware_callback',
      orderId,
      binCode: canonical?.code || null,
      details: `Arm ESP32 acknowledged route command${canonical ? ` for ${canonical.displayName}` : ''}`
    });

    if (io) {
      io.emit('command:updated', {
        id: commandId,
        status: 'ACKED',
        parcelId: cmd.parcel_id,
        orderId,
        binCode: canonical?.code || null,
        timestamp: now
      });
      io.emit('pipeline:state', getPipelineSnapshot());
    }

    return { success: true };
  });
}

/**
 * Device completes command execution successfully.
 */
export function completeCommand(commandId: string, durationMs: number = 2000, io?: SocketIOServer | null) {
  const now = nowSqlUtc();
  return transaction(() => {
    const cmd = queryOne<{ id: string; parcel_id: string; bin_id: string; payload_json: string; status: string }>(
      "SELECT id, parcel_id, bin_id, payload_json, status FROM hardware_commands WHERE id = ?", [commandId]
    );
    if (!cmd) return { success: false, error: 'Command not found' };
    if (cmd.status === 'DONE') {
      return { success: false, error: 'Command already completed' };
    }
    if (cmd.status === 'FAILED') {
      return { success: false, error: 'Command already failed' };
    }

    let disposalCounted = false;
    try {
      const parsed = JSON.parse(cmd.payload_json || '{}');
      disposalCounted = Boolean(parsed.disposalCounted);
    } catch {}

    // Update command
    run("UPDATE hardware_commands SET status = 'DONE', completed_at = ?, updated_at = ? WHERE id = ?", [now, now, commandId]);

    const canonical = getCanonicalBinById(cmd.bin_id);
    const bin = cmd.bin_id ? queryOne<{ label: string }>("SELECT label FROM bins WHERE id = ?", [cmd.bin_id]) : null;
    const binLabel = canonical?.displayName || bin?.label || 'BIN';

    if (cmd.parcel_id) {
      // Update parcel
      run("UPDATE parcels SET status = 'SORTED', sorted_at = ?, updated_at = ? WHERE id = ?", [now, now, cmd.parcel_id]);

      const parcel = queryOne<{ order_id: string }>("SELECT order_id FROM parcels WHERE id = ?", [cmd.parcel_id]);
      if (parcel) {
        if (cmd.bin_id && !disposalCounted) {
          run("UPDATE bins SET parcel_count = parcel_count + 1, updated_at = ? WHERE id = ?", [now, cmd.bin_id]);
        }

        const isDisposal = canonical?.isDisposal || cmd.bin_id === DISPOSAL_BIN.binId;
        if (isDisposal) {
          transitionOrderStatus(parcel.order_id, 'DISPOSED', `Automated sort complete into ${binLabel}`, io, true);
        } else {
          transitionOrderStatus(parcel.order_id, 'SORTED', `Automated sort complete into ${binLabel}`, io, true);
        }
        run(
          "UPDATE orders SET assigned_bin_id = ?, assigned_bin = ?, updated_at = ? WHERE id = ?",
          [cmd.bin_id, binLabel, now, parcel.order_id]
        );

        // Sorting log
        const order = queryOne<{ destination_city: string }>("SELECT destination_city FROM orders WHERE id = ?", [parcel.order_id]);
        const city = order?.destination_city || binLabel;
        const logId = `sort-${parcel.order_id}-${Date.now()}`;
        run(
          `INSERT INTO sorting_logs (id, order_id, parcel_id, detected_at, destination_city, assigned_bin, assigned_bin_id, sort_result, duration_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'SUCCESS', ?)`,
          [logId, parcel.order_id, cmd.parcel_id, now, city, binLabel, cmd.bin_id, durationMs]
        );

        recordAudit({
          eventType: 'SORT_COMPLETED',
          actor: 'hardware-bridge',
          source: 'hardware_callback',
          orderId: parcel.order_id,
          binCode: canonical?.code || cmd.bin_id,
          details: `Physical sort completed into ${binLabel} (${durationMs}ms)`
        });

        if (io) {
          io.emit('sorting:completed', { orderId: parcel.order_id, bin: binLabel, result: 'SUCCESS', durationMs });
        }
      }
    } else if (cmd.bin_id) {
      if (!disposalCounted) {
        run("UPDATE bins SET parcel_count = parcel_count + 1, updated_at = ? WHERE id = ?", [now, cmd.bin_id]);
      }
      recordAudit({
        eventType: 'SORT_COMPLETED',
        actor: 'hardware-bridge',
        source: 'hardware_callback',
        binCode: canonical?.code || cmd.bin_id,
        details: `Physical arm placement completed into ${binLabel} (${durationMs}ms)`
      });
      if (io) {
        io.emit('sorting:completed', { orderId: null, bin: binLabel, result: 'SUCCESS', durationMs });
      }
    }

    // Resume conveyor if no pending faults
    const activeFaults = queryOne<{ cnt: number }>("SELECT COUNT(*) as cnt FROM pipeline_faults WHERE acked_at IS NULL")?.cnt || 0;
    if (activeFaults === 0) {
      setDesiredConveyor('RUN', 'Sort completed successfully', io);
    }

    if (io) {
      io.emit('command:updated', {
        id: commandId,
        status: 'DONE',
        parcelId: cmd.parcel_id || null,
        binCode: canonical?.code || cmd.bin_id || null,
        durationMs,
        timestamp: now
      });
      io.emit('pipeline:state', getPipelineSnapshot());
    }

    return { success: true };
  });
}

/**
 * Device reports command failure.
 */
export function failCommand(commandId: string, reason: string, io?: SocketIOServer | null) {
  const now = nowSqlUtc();
  return transaction(() => {
    const cmd = queryOne<{ id: string; parcel_id: string }>("SELECT id, parcel_id FROM hardware_commands WHERE id = ?", [commandId]);
    if (!cmd) return { success: false, error: 'Command not found' };

    run("UPDATE hardware_commands SET status = 'FAILED', failure_reason = ?, completed_at = ?, updated_at = ? WHERE id = ?", [reason, now, now, commandId]);

    if (cmd.parcel_id) {
      run("UPDATE parcels SET status = 'FAILED', updated_at = ? WHERE id = ?", [now, cmd.parcel_id]);
      const faultId = `fault-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      run("INSERT INTO pipeline_faults (id, type, parcel_id, detail, created_at) VALUES (?, 'ARM_FAULT', ?, ?, ?)", [faultId, cmd.parcel_id, reason, now]);

      if (io) {
        io.emit('fault:created', { id: faultId, type: 'ARM_FAULT', parcel_id: cmd.parcel_id, detail: reason, created_at: now, acked_at: null, acked_by: null });
      }
    }

    createSystemAlert({
      type: 'HARDWARE_ERROR',
      severity: 'critical',
      message: `Sorter command ${commandId} failed: ${reason}`,
      dedupeKey: `cmd-fail-${commandId}`,
      io
    });
    recordAudit({
      eventType: 'HARDWARE_COMMAND',
      actor: 'hardware-bridge',
      source: 'hardware_callback',
      details: `Command ${commandId} failed: ${reason}`
    });

    setDesiredConveyor('HOLD', `Sorter command failed: ${reason}`, io);
    if (io) {
      io.emit('command:updated', {
        id: commandId,
        status: 'FAILED',
        parcelId: cmd.parcel_id || null,
        reason,
        timestamp: now
      });
      io.emit('pipeline:state', getPipelineSnapshot());
    }
    return { success: true };
  });
}

/**
 * Emergency Stop Trigger.
 */
export function triggerEmergencyStop(operatorId?: string, io?: SocketIOServer | null) {
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  return transaction(() => {
    // 1. Immediately halt conveyor
    setDesiredConveyor('STOP', 'Emergency stop triggered', io);
    machineState.conveyor = 'EMERGENCY_STOPPED';

    // 2. Cancel all queued or released commands
    run("UPDATE hardware_commands SET status = 'CANCELLED', failure_reason = 'E-STOP engaged', updated_at = ? WHERE status IN ('QUEUED', 'RELEASED')", [now]);

    // 3. Insert pipeline fault
    const faultId = `estop-${Date.now()}`;
    run("INSERT INTO pipeline_faults (id, type, detail, created_at) VALUES (?, 'ESTOP', 'Emergency Stop engaged by operator', ?)", [faultId, now]);

    // 4. Alert log
    const alertId = `alt-es-${Date.now()}`;
    run("INSERT INTO alerts (id, type, severity, message, resolved, created_at) VALUES (?, 'MACHINE_OFFLINE', 'critical', 'EMERGENCY STOP ENGAGED on Sorter. All motion arrested.', 0, ?)", [alertId, now]);

    if (io) {
      io.emit('fault:created', { id: faultId, type: 'ESTOP', parcel_id: null, detail: 'Emergency Stop engaged by operator', created_at: now, acked_at: null, acked_by: null });
      io.emit('machine:status', machineState);
      io.emit('pipeline:state', getPipelineSnapshot());
    }

    return { success: true, faultId };
  });
}

/**
 * Emergency Stop Reset (Requires explicit operator confirmation).
 */
export function resetEmergencyStop(operatorId?: string, io?: SocketIOServer | null) {
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  return transaction(() => {
    // Acknowledge ESTOP faults
    run("UPDATE pipeline_faults SET acked_at = ?, acked_by = ? WHERE type = 'ESTOP' AND acked_at IS NULL", [now, operatorId || 'operator']);
    run("UPDATE alerts SET resolved = 1 WHERE type = 'MACHINE_OFFLINE' AND message LIKE '%EMERGENCY STOP%'");

    // Put conveyor in HOLD status (operator must explicitly press START to resume motion)
    setDesiredConveyor('HOLD', 'E-STOP reset by operator', io);
    machineState.conveyor = 'STOPPED';

    if (io) {
      io.emit('conveyor:desired', { state: 'HOLD' });
      io.emit('machine:status', machineState);
      io.emit('pipeline:state', getPipelineSnapshot());
    }

    return { success: true, message: 'Emergency Stop cleared. Conveyor placed in HOLD — press Start when clear.' };
  });
}

/**
 * Get unified pipeline state snapshot for Operator page.
 */
export function getPipelineSnapshot(): PipelineSnapshot {
  const cfg = getConfig();
  const nowMs = Date.now();
  const heartbeatTimeout = cfg.HEARTBEAT_TIMEOUT_MS;

  // 1. Devices and heartbeats
  const rawDevices = query<any>("SELECT * FROM device_heartbeats");
  const devices: DeviceHeartbeatRecord[] = ['conveyor-esp32', 'arm-esp32'].map(devId => {
    const found = rawDevices.find((d: any) => d.device_id === devId);
    const isoUtc = found?.last_seen_at
      ? (found.last_seen_at.includes('T') || found.last_seen_at.endsWith('Z')
          ? found.last_seen_at
          : `${found.last_seen_at.replace(' ', 'T')}Z`)
      : '';
    const lastSeenMs = isoUtc ? new Date(isoUtc).getTime() : 0;
    const isOnline = cfg.HARDWARE_MODE === 'simulator' ? true : (found && Number.isFinite(lastSeenMs) ? (nowMs - lastSeenMs < heartbeatTimeout) : false);

    return {
      device_id: devId,
      last_seen_at: found ? found.last_seen_at : 'Never',
      firmware: found ? found.firmware : null,
      rssi: found ? found.rssi : null,
      state_json: found ? found.state_json : null,
      is_online: isOnline,
      has_heartbeat: Boolean(found && Number.isFinite(lastSeenMs) && nowMs - lastSeenMs < heartbeatTimeout)
    };
  });

  // 2. Conveyor state
  const { state: desiredState, speedPct, revision } = getDesiredConveyorState();

  // 3. Current parcel in flight
  const rawCurrentParcel = queryOne<any>(`
    SELECT p.*, o.destination_city, o.status as order_status, u.name as customer_name,
           b.label as bin_label, b.bin_number
    FROM parcels p
    JOIN orders o ON p.order_id = o.id
    LEFT JOIN users u ON o.customer_id = u.id
    LEFT JOIN bins b ON p.assigned_bin_id = b.id
    WHERE p.status IN ('SCANNED', 'AT_PICK_POINT', 'SORTING')
    ORDER BY p.scanned_at DESC
    LIMIT 1
  `) || null;

  const currentParcel = rawCurrentParcel
    ? (() => {
        const prod = getOrderProductSummary(rawCurrentParcel.order_id);
        return {
          ...rawCurrentParcel,
          product_summary: prod.summary,
          primary_sku: prod.primarySku,
          item_count: prod.itemCount
        };
      })()
    : null;

  // 4. Recent scans enriched with order, product, destination, and routing outcome
  const rawRecentScans = query<any>(`
    SELECT se.*, p.order_id, o.destination_city, o.assigned_bin, b.label as parcel_bin_label, p.status as parcel_status
    FROM scan_events se
    LEFT JOIN parcels p ON se.parcel_id = p.id
    LEFT JOIN orders o ON p.order_id = o.id
    LEFT JOIN bins b ON p.assigned_bin_id = b.id
    ORDER BY se.created_at DESC
    LIMIT 20
  `);

  const bridgeOnline = isArmBridgeOnline();
  const recentScans: ScanEvent[] = rawRecentScans.map((se: any) => {
    const prod = getOrderProductSummary(se.order_id);
    const cmd = se.parcel_id
      ? queryOne<{ status: string; failure_reason: string | null; bin_id: string | null }>(
          `SELECT status, failure_reason, bin_id FROM hardware_commands WHERE parcel_id = ? ORDER BY created_at DESC LIMIT 1`,
          [se.parcel_id]
        )
      : se.result === 'DISPOSABLE_FALLBACK'
      ? queryOne<{ status: string; failure_reason: string | null; bin_id: string | null }>(
          `SELECT status, failure_reason, bin_id FROM hardware_commands WHERE bin_id = 'bin-4' ORDER BY created_at DESC LIMIT 1`
        )
      : null;

    const destinationLabel =
      se.result === 'DISPOSABLE_FALLBACK'
        ? 'Disposal'
        : se.parcel_bin_label || se.assigned_bin || se.destination_city || (se.result === 'ACCEPTED' ? 'Maharashtra' : '—');

    const routingState = formatRoutingStateLabel(
      cmd?.status,
      se.parcel_status,
      se.result,
      destinationLabel,
      bridgeOnline,
      cmd?.failure_reason
    );

    return {
      ...se,
      product_summary: prod.summary,
      destination_label: destinationLabel,
      command_status: cmd?.status || null,
      routing_state: routingState
    };
  });

  // Compute prominent latestActivity (prioritize live currentParcel, otherwise newest genuine scan/disposal event)
  let latestActivity: LatestPipelineActivity | null = null;
  if (currentParcel) {
    const cmd = queryOne<{ status: string; failure_reason: string | null }>(
      `SELECT status, failure_reason FROM hardware_commands WHERE parcel_id = ? ORDER BY created_at DESC LIMIT 1`,
      [currentParcel.id]
    );
    const destinationLabel = currentParcel.bin_label || currentParcel.destination_city || 'Unknown';
    latestActivity = {
      id: `live-${currentParcel.id}`,
      parcelId: currentParcel.id,
      orderId: currentParcel.order_id,
      productSummary: currentParcel.product_summary || null,
      scanResult: 'ACCEPTED',
      destination: destinationLabel,
      binNumber: currentParcel.bin_number || null,
      commandStatus: cmd?.status || null,
      bridgeOnline,
      routingState: formatRoutingStateLabel(
        cmd?.status,
        currentParcel.status,
        'ACCEPTED',
        destinationLabel,
        bridgeOnline,
        cmd?.failure_reason
      ),
      timestamp: currentParcel.scanned_at || currentParcel.updated_at
    };
  } else if (recentScans.length > 0) {
    const newest = recentScans[0];
    latestActivity = {
      id: newest.id,
      parcelId: newest.parcel_id,
      orderId: newest.order_id || null,
      productSummary: newest.product_summary || null,
      scanResult: newest.result,
      destination: newest.destination_label || '—',
      binNumber: newest.destination_label === 'Disposal' ? 4 : null,
      commandStatus: newest.command_status || null,
      bridgeOnline,
      reason: newest.reason,
      routingState: newest.routing_state || 'Waiting',
      timestamp: newest.created_at
    };
  }

  // 5. Active and recent commands
  const commands = query<HardwareCommand>(`
    SELECT hc.*, b.label as bin_label, b.bin_number
    FROM hardware_commands hc
    LEFT JOIN bins b ON hc.bin_id = b.id
    ORDER BY hc.created_at DESC
    LIMIT 20
  `);

  // 6. Active faults
  const activeFaults = query<PipelineFault>(`
    SELECT * FROM pipeline_faults
    WHERE acked_at IS NULL
    ORDER BY created_at DESC
    LIMIT 10
  `);

  // 7. Canonical 4 Bins ONLY (Maharashtra, Pune, Delhi, Disposal)
  const bins = query<Bin>(`
    SELECT b.*, c.name as category_name
    FROM bins b
    LEFT JOIN categories c ON b.category_id = c.id
    WHERE b.is_active = 1 AND b.bin_number BETWEEN 1 AND 4
    ORDER BY b.bin_number ASC
  `);

  const conveyorDev = devices.find(d => d.device_id === 'conveyor-esp32');
  const armDev = devices.find(d => d.device_id === 'arm-esp32');
  const irKnown =
    cfg.HARDWARE_MODE === 'simulator' ||
    Boolean(conveyorDev?.has_heartbeat) ||
    currentIr1State === 'ACTIVE' ||
    currentIr2State === 'ACTIVE' ||
    Object.keys(lastIrEvents).length > 0;
    const armOnline = cfg.HARDWARE_MODE === 'simulator' ? true : Boolean(armDev?.has_heartbeat);
    let pca9685Online: boolean | null = cfg.HARDWARE_MODE === 'simulator' ? true : null;
    if (cfg.HARDWARE_MODE !== 'simulator' && armDev?.state_json) {
      try {
        const parsedArmState = JSON.parse(armDev.state_json);
        if (typeof parsedArmState?.pca9685Online === 'boolean') {
          pca9685Online = parsedArmState.pca9685Online;
        }
      } catch {}
    }

  return {
    mode: cfg.HARDWARE_MODE,
    devices,
    camera: getCameraStatus(),
    conveyor: {
      desiredState,
      speedPct,
      revision,
      machineConveyor: cfg.HARDWARE_MODE === 'simulator' ? machineState.conveyor : desiredState,
      motorRpm: cfg.HARDWARE_MODE === 'simulator' ? machineState.motorRpm : 0
    },
    irSensors: {
      ir1: currentIr1State,
      ir2: currentIr2State,
      known: irKnown
    },
    robotArm: {
      state: armOnline ? machineState.robot : 'IDLE',
      currentAction: armOnline && machineState.robot === 'BUSY' ? 'SORTING_TO_BIN' : 'IDLE',
      targetBin: machineState.activeOrderBin,
      online: Boolean(armDev?.has_heartbeat),
      pca9685Online
    },
    currentParcel,
    latestActivity,
    recentScans,
    commands,
    activeFaults,
    bins
  };
}

/**
 * Check timeouts on arm commands:
 * - SENT commands exceeding ARM_ACK_TIMEOUT_MS without ACK
 * - ACKED commands exceeding ARM_COMPLETE_TIMEOUT_MS without COMPLETE
 */
export function checkArmTimeouts(io?: SocketIOServer | null) {
  const cfg = getConfig();
  const nowMs = Date.now();
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const timedOutResults: { commandId: string; type: string }[] = [];

  // 1. Check SENT commands waiting for ACK
  const ackCutoff = new Date(nowMs - cfg.ARM_ACK_TIMEOUT_MS).toISOString().replace('T', ' ').substring(0, 19);
  const pendingAck = query<{ id: string; parcel_id: string; updated_at: string }>(
    "SELECT id, parcel_id, updated_at FROM hardware_commands WHERE status = 'SENT' AND updated_at < ?",
    [ackCutoff]
  );

  for (const cmd of pendingAck) {
    transaction(() => {
      run(
        "UPDATE hardware_commands SET status = 'FAILED', failure_reason = 'ARM_ACK_TIMEOUT', completed_at = ?, updated_at = ? WHERE id = ?",
        [now, now, cmd.id]
      );
      if (cmd.parcel_id) {
        run("UPDATE parcels SET status = 'FAILED', updated_at = ? WHERE id = ?", [now, cmd.parcel_id]);
      }
      const faultId = `fault-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      run(
        "INSERT INTO pipeline_faults (id, type, parcel_id, detail, created_at) VALUES (?, 'ARM_TIMEOUT', ?, ?, ?)",
        [faultId, cmd.parcel_id || null, `Arm failed to acknowledge command ${cmd.id} within ${cfg.ARM_ACK_TIMEOUT_MS}ms`, now]
      );
      setDesiredConveyor('HOLD', 'Arm ACK timeout', io);
      if (io) {
        io.emit('fault:created', {
          id: faultId,
          type: 'ARM_TIMEOUT',
          parcel_id: cmd.parcel_id || null,
          detail: `Arm ACK timeout on command ${cmd.id}`,
          created_at: now,
          acked_at: null,
          acked_by: null
        });
      }
      timedOutResults.push({ commandId: cmd.id, type: 'ARM_ACK_TIMEOUT' });
    });
  }

  // 2. Check ACKED commands waiting for COMPLETE
  const completeCutoff = new Date(nowMs - cfg.ARM_COMPLETE_TIMEOUT_MS).toISOString().replace('T', ' ').substring(0, 19);
  const pendingComplete = query<{ id: string; parcel_id: string; updated_at: string }>(
    "SELECT id, parcel_id, updated_at FROM hardware_commands WHERE status = 'ACKED' AND updated_at < ?",
    [completeCutoff]
  );

  for (const cmd of pendingComplete) {
    transaction(() => {
      run(
        "UPDATE hardware_commands SET status = 'FAILED', failure_reason = 'ARM_COMPLETE_TIMEOUT', completed_at = ?, updated_at = ? WHERE id = ?",
        [now, now, cmd.id]
      );
      if (cmd.parcel_id) {
        run("UPDATE parcels SET status = 'FAILED', updated_at = ? WHERE id = ?", [now, cmd.parcel_id]);
      }
      const faultId = `fault-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      run(
        "INSERT INTO pipeline_faults (id, type, parcel_id, detail, created_at) VALUES (?, 'ARM_TIMEOUT', ?, ?, ?)",
        [faultId, cmd.parcel_id || null, `Arm failed to complete command ${cmd.id} within ${cfg.ARM_COMPLETE_TIMEOUT_MS}ms`, now]
      );
      setDesiredConveyor('HOLD', 'Arm COMPLETE timeout', io);
      if (io) {
        io.emit('fault:created', {
          id: faultId,
          type: 'ARM_TIMEOUT',
          parcel_id: cmd.parcel_id || null,
          detail: `Arm COMPLETE timeout on command ${cmd.id}`,
          created_at: now,
          acked_at: null,
          acked_by: null
        });
      }
      timedOutResults.push({ commandId: cmd.id, type: 'ARM_COMPLETE_TIMEOUT' });
    });
  }

  return timedOutResults;
}

/**
 * Watchdog timer check: flags offline devices and checks command timeouts.
 */
export function checkDeviceWatchdog(io?: SocketIOServer | null) {
  // Always verify arm timeouts
  checkArmTimeouts(io);

  const cfg = getConfig();
  if (cfg.HARDWARE_MODE === 'simulator') return; // Do not flag offline in simulator mode

  const timeoutMs = cfg.HEARTBEAT_TIMEOUT_MS;
  const cutoff = new Date(Date.now() - timeoutMs).toISOString().replace('T', ' ').substring(0, 19);

  const offlineDevices = query<{ device_id: string }>(
    "SELECT device_id FROM device_heartbeats WHERE last_seen_at < ?",
    [cutoff]
  );

  for (const dev of offlineDevices) {
    const existing = queryOne<{ id: string }>(
      "SELECT id FROM pipeline_faults WHERE type = 'DEVICE_OFFLINE' AND detail LIKE ? AND acked_at IS NULL",
      [`%${dev.device_id}%`]
    );

    if (!existing) {
      const faultId = `fault-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const now = nowSqlUtc();
      run(
        "INSERT INTO pipeline_faults (id, type, detail, created_at) VALUES (?, 'DEVICE_OFFLINE', ?, ?)",
        [faultId, `Device ${dev.device_id} heartbeat lost (> ${timeoutMs}ms)`, now]
      );
      createSystemAlert({
        type: 'HARDWARE_ERROR',
        severity: 'critical',
        message: `Hardware device ${dev.device_id} heartbeat lost`,
        dedupeKey: `hw-offline-${dev.device_id}`,
        io
      });
      setDesiredConveyor('HOLD', `Device ${dev.device_id} went offline`, io);

      if (io) {
        io.emit('fault:created', {
          id: faultId,
          type: 'DEVICE_OFFLINE',
          parcel_id: null,
          detail: `Device ${dev.device_id} heartbeat lost`,
          created_at: now,
          acked_at: null,
          acked_by: null
        });
      }
    }
  }
}

/**
 * Build the 2-IR-sensor parcel lifecycle checklist & telemetry report
 * (Order -> Picking -> QR Generated -> IR1 -> Camera QR -> IR2 -> Arm -> Bin).
 */
export function getParcelProgressReport(orderOrParcelId?: string): ParcelProgressReport {
  let parcel: any = null;
  let order: any = null;
  let unlinkedDisposal: { reason: string; source: string; created_at: string } | null = null;

  if (orderOrParcelId) {
    parcel = queryOne<any>(
      `SELECT p.*, b.bin_number, b.label as bin_label
       FROM parcels p
       LEFT JOIN bins b ON p.assigned_bin_id = b.id
       WHERE p.id = ? OR p.order_id = ?
       ORDER BY p.created_at DESC LIMIT 1`,
      [orderOrParcelId, orderOrParcelId]
    );
    const resolvedOrderId = parcel?.order_id || orderOrParcelId;
    order = queryOne<any>(
      `SELECT o.*, b.bin_number, b.label as bin_label
       FROM orders o
       LEFT JOIN bins b ON o.assigned_bin_id = b.id
       WHERE o.id = ?`,
      [resolvedOrderId]
    );
  } else {
    parcel = queryOne<any>(
      `SELECT p.*, b.bin_number, b.label as bin_label
       FROM parcels p
       LEFT JOIN bins b ON p.assigned_bin_id = b.id
       WHERE p.status IN ('SCANNED', 'AT_PICK_POINT', 'SORTING')
       ORDER BY p.updated_at DESC LIMIT 1`
    );

    if (parcel) {
      order = queryOne<any>(
        `SELECT o.*, b.bin_number, b.label as bin_label
         FROM orders o
         LEFT JOIN bins b ON o.assigned_bin_id = b.id
         WHERE o.id = ?`,
        [parcel.order_id]
      );
    } else {
      const latestParcel = queryOne<any>(
        `SELECT p.*, b.bin_number, b.label as bin_label
         FROM parcels p
         LEFT JOIN bins b ON p.assigned_bin_id = b.id
         ORDER BY COALESCE(p.updated_at, p.created_at) DESC LIMIT 1`
      );
      const latestOrder = queryOne<any>(
        `SELECT o.*, b.bin_number, b.label as bin_label
         FROM orders o
         LEFT JOIN bins b ON o.assigned_bin_id = b.id
         WHERE o.status NOT IN ('CANCELLED', 'DELIVERED')
         ORDER BY COALESCE(o.updated_at, o.created_at) DESC LIMIT 1`
      );
      const latestDisposal = queryOne<{ parcel_id: string | null; order_id: string | null; reason: string; source: string; created_at: string }>(
        `SELECT parcel_id, order_id, reason, source, created_at FROM disposal_events ORDER BY created_at DESC LIMIT 1`
      );

      const parcelTs = latestParcel?.updated_at || latestParcel?.created_at || '';
      const orderTs = latestOrder?.updated_at || latestOrder?.created_at || '';
      const disposalTs = latestDisposal?.created_at || '';

      if (latestDisposal && !latestDisposal.parcel_id && !latestDisposal.order_id && disposalTs >= parcelTs && disposalTs >= orderTs) {
        unlinkedDisposal = latestDisposal;
      } else if (latestOrder && orderTs > parcelTs) {
        order = latestOrder;
        parcel = queryOne<any>(
          `SELECT p.*, b.bin_number, b.label as bin_label
           FROM parcels p
           LEFT JOIN bins b ON p.assigned_bin_id = b.id
           WHERE p.order_id = ?
           ORDER BY p.created_at DESC LIMIT 1`,
          [latestOrder.id]
        );
      } else if (latestParcel) {
        parcel = latestParcel;
        order = queryOne<any>(
          `SELECT o.*, b.bin_number, b.label as bin_label
           FROM orders o
           LEFT JOIN bins b ON o.assigned_bin_id = b.id
           WHERE o.id = ?`,
          [latestParcel.order_id]
        );
      }
    }
  }

  const orderId: string | null = order?.id || parcel?.order_id || null;
  const parcelId: string | null = parcel?.id || null;
  const orderStatus: string | null = order?.status || null;
  const parcelStatus: string | null = parcel?.status || null;
  const prod = getOrderProductSummary(orderId);

  const historyRows = orderId
    ? query<{ status: string; changed_at: string; note: string | null }>(
        `SELECT status, changed_at, note FROM order_status_history WHERE order_id = ? ORDER BY changed_at ASC`,
        [orderId]
      )
    : [];

  const auditRows = orderId
    ? query<{ event_type: string; source: string; timestamp: string; details: string }>(
        `SELECT event_type, source, timestamp, details FROM audit_logs WHERE order_id = ? ORDER BY timestamp ASC`,
        [orderId]
      )
    : [];

  const scanRow = parcelId
    ? queryOne<{ result: string; source: string; reason: string | null; created_at: string }>(
        `SELECT result, source, reason, created_at FROM scan_events WHERE parcel_id = ? ORDER BY created_at DESC LIMIT 1`,
        [parcelId]
      )
    : null;

  const disposalRow = (parcelId || orderId)
    ? queryOne<{ reason: string; source: string; created_at: string }>(
        `SELECT reason, source, created_at FROM disposal_events WHERE parcel_id = ? OR order_id = ? ORDER BY created_at DESC LIMIT 1`,
        [parcelId || '', orderId || '']
      )
    : unlinkedDisposal;

  const cmdRow = parcelId
    ? queryOne<{ status: string; device_id: string; failure_reason: string | null; created_at: string; updated_at: string; completed_at: string | null }>(
        `SELECT status, device_id, failure_reason, created_at, updated_at, completed_at FROM hardware_commands WHERE parcel_id = ? ORDER BY created_at DESC LIMIT 1`,
        [parcelId]
      )
    : null;

  const canonicalDest = order?.destination_city ? getCanonicalBinById(order.assigned_bin_id) : null;
  const isDisposal = orderStatus === 'DISPOSED' || parcelStatus === 'DISPOSED' || Boolean(disposalRow);
  const binNumber: number | null = isDisposal ? 4 : (parcel?.bin_number ?? order?.bin_number ?? canonicalDest?.binNumber ?? null);
  const binLabel: string = isDisposal ? 'Disposal' : (parcel?.bin_label || order?.bin_label || order?.destination_city || 'Unassigned');

  const findHist = (...statuses: string[]) => historyRows.find(h => statuses.includes(h.status));
  const findAudit = (eventType: string, source?: string) =>
    auditRows.find(a => a.event_type === eventType && (!source || a.source === source));

  const confirmedHist = findHist('ORDER_PLACED', 'PLACED', 'CONFIRMED');
  const pickedOrPackedHist = findHist('PICKED', 'PACKED', 'PACKING');
  const ir1Audit = findAudit('PARCEL_DETECTED', 'IR1');
  const ir1Hist = findHist('IR1_DETECTED');
  const ir2Audit = findAudit('PARCEL_DETECTED', 'IR2');
  const ir2Hist = findHist('DETECTED', 'AT_PICK_POINT');

  const qrVerified = Boolean(
    parcel?.scanned_at ||
    scanRow?.result === 'ACCEPTED' ||
    ['SCANNED', 'AT_PICK_POINT', 'SORTING', 'SORTED'].includes(parcelStatus || '')
  );
  const scanFault = Boolean(
    scanRow && ['BAD_CHECKSUM', 'INVALID_FORMAT', 'UNKNOWN_PARCEL', 'REJECTED', 'DISPOSABLE_FALLBACK'].includes(scanRow.result)
  );

  const steps: ParcelProgressStep[] = [
    {
      key: 'ORDER_CONFIRMED',
      label: 'Customer Order Confirmed',
      status: order ? 'verified' : 'pending',
      timestamp: confirmedHist?.changed_at || order?.created_at || null,
      source: 'customer_checkout',
      parcelId,
      result: order ? (orderStatus || 'CONFIRMED') : null,
      detail: orderId ? `Order ${orderId} queued for fulfillment` : null
    },
    {
      key: 'PICKING_PACKING',
      label: 'Operator Picking & Packing',
      status: ['PACKED', 'CONVEYOR_READY', 'ON_CONVEYOR', 'IR1_DETECTED', 'QR_SCANNING', 'SCANNING', 'QR_VERIFIED', 'SCANNED', 'ROUTE_IDENTIFIED', 'DETECTED', 'AT_PICK_POINT', 'SORTING', 'SORTED', 'DISPATCHED', 'DELIVERED'].includes(orderStatus || '')
        ? 'verified'
        : ['PICKING', 'PICKED', 'PACKING'].includes(orderStatus || '')
        ? 'processing'
        : 'pending',
      timestamp: pickedOrPackedHist?.changed_at || null,
      source: 'packing_table',
      parcelId,
      result: orderStatus,
      detail: prod.summary || null
    },
    {
      key: 'QR_GENERATED',
      label: 'Unique Parcel QR Generated',
      status: parcel ? 'verified' : 'pending',
      timestamp: parcel?.created_at || null,
      source: 'label_studio',
      parcelId,
      result: parcel ? 'LABELED' : null,
      detail: parcel?.label_payload || null
    },
    {
      key: 'IR1_DETECTED',
      label: 'IR Sensor 1 — Conveyor Infeed',
      status: (ir1Audit || ir1Hist || qrVerified || parcel?.at_pick_point_at || ['IR1_DETECTED', 'SCANNING', 'QR_SCANNING', 'SCANNED', 'DETECTED', 'AT_PICK_POINT', 'SORTING', 'SORTED'].includes(orderStatus || ''))
        ? 'verified'
        : currentIr1State === 'ACTIVE'
        ? 'processing'
        : 'pending',
      timestamp: ir1Audit?.timestamp || ir1Hist?.changed_at || null,
      source: 'IR1 (GPIO 27)',
      parcelId,
      result: ir1Audit || ir1Hist ? 'DETECTED' : (currentIr1State === 'ACTIVE' ? 'ACTIVE' : null),
      detail: 'Infeed & camera scan checkpoint'
    },
    {
      key: 'QR_VERIFIED',
      label: 'Camera — QR Detected & Verified',
      status: scanFault || isDisposal
        ? 'fault'
        : qrVerified
        ? 'verified'
        : currentIr1State === 'ACTIVE'
        ? 'processing'
        : 'pending',
      timestamp: parcel?.scanned_at || scanRow?.created_at || null,
      source: scanRow?.source || 'browser_camera',
      parcelId,
      result: scanRow?.result || (qrVerified ? 'ACCEPTED' : null),
      detail: disposalRow?.reason || scanRow?.reason || (qrVerified ? `Validated for ${binLabel} (Bin ${binNumber ?? '-'})` : null)
    },
    {
      key: 'IR2_DETECTED',
      label: 'IR Sensor 2 — Robotic Pickup Point',
      status: (ir2Audit || ir2Hist || parcel?.at_pick_point_at || ['AT_PICK_POINT', 'SORTING', 'SORTED'].includes(parcelStatus || ''))
        ? 'verified'
        : currentIr2State === 'ACTIVE'
        ? 'processing'
        : 'pending',
      timestamp: parcel?.at_pick_point_at || ir2Audit?.timestamp || ir2Hist?.changed_at || null,
      source: 'IR2 (GPIO 26)',
      parcelId,
      result: parcel?.at_pick_point_at || ir2Audit ? 'AT_PICK_POINT' : (currentIr2State === 'ACTIVE' ? 'ACTIVE' : null),
      detail: 'Local motor arrest & arm pickup authorization'
    },
    {
      key: 'ROBOT_SORTING',
      label: 'Robotic Arm Pick & Place',
      status: cmdRow?.status === 'FAILED'
        ? 'fault'
        : (cmdRow?.status === 'DONE' || parcelStatus === 'SORTED')
        ? 'verified'
        : (cmdRow?.status === 'ACKED' || cmdRow?.status === 'SENT' || parcelStatus === 'SORTING')
        ? 'processing'
        : 'pending',
      timestamp: cmdRow?.completed_at || cmdRow?.updated_at || null,
      source: 'arm-esp32 (PCA9685)',
      parcelId,
      result: cmdRow?.status || null,
      detail: cmdRow?.failure_reason || `7-servo transfer to ${binLabel}`
    },
    {
      key: 'BIN_PLACED',
      label: isDisposal ? 'Disposal Bin 4 Placement' : 'Destination Bin Placement',
      status: isDisposal
        ? 'fault'
        : (parcelStatus === 'SORTED' || ['SORTED', 'DISPATCHED', 'DELIVERED'].includes(orderStatus || ''))
        ? 'verified'
        : 'pending',
      timestamp: parcel?.sorted_at || disposalRow?.created_at || null,
      source: isDisposal ? 'DISPOSAL' : 'sorting_logs',
      parcelId,
      result: isDisposal ? 'DISPOSED' : (parcelStatus === 'SORTED' ? 'SORTED' : null),
      detail: binNumber ? `Bin ${binNumber} (${binLabel})` : binLabel
    }
  ];

  return {
    orderId,
    parcelId,
    productSummary: prod.summary,
    sku: prod.primarySku,
    quantity: prod.itemCount,
    destination: order?.destination_city || binLabel,
    binNumber,
    binLabel,
    orderStatus,
    parcelStatus,
    qrPayload: parcel?.label_payload || null,
    qrVerified,
    isDisposal,
    disposalReason: disposalRow?.reason || null,
    steps
  };
}

