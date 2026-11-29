import { Server as SocketIOServer } from 'socket.io';
import { query, queryOne, run } from '../db';
import { transitionOrderStatus } from '../orderStateMachine';
import {
  buildOrderQrPayload,
  parseQrPayload,
  resolveDestinationBin,
  getServoAngleForBin,
  DestinationMapping
} from '../../shared/lib/sortingPipeline';
import { MachinePendingCommand, OrderHardwareState } from '../../types';

export interface MachineState {
  esp32: 'ONLINE' | 'OFFLINE';
  wifi: 'CONNECTED' | 'DISCONNECTED';
  sensor: 'ACTIVE' | 'IDLE';
  ir1Sensor: 'ACTIVE' | 'IDLE';
  ir3Sensor: 'ACTIVE' | 'IDLE';
  cameraStatus: 'SCANNING' | 'VERIFIED' | 'NO_QR_ALERT' | 'IDLE';
  lastScannedQr: string | null;
  lastScannedOrderId: string | null;
  trashCount: number;
  pendingCommand: MachinePendingCommand | null;
  conveyor: 'RUNNING' | 'STOPPED' | 'PAUSED' | 'EMERGENCY_STOPPED';
  robot: 'READY' | 'BUSY' | 'IDLE' | 'FAULT';
  motorRpm: number;
  activeOrderId: string | null;
  activeOrderCity: string | null;
  activeOrderBin: string | null;
  cameraFps: number;
  cameraResolution: string;
}

let ioInstance: SocketIOServer | null = null;
let simulationInterval: NodeJS.Timeout | null = null;
let statusBroadcastInterval: NodeJS.Timeout | null = null;
let isProcessingOrder = false;

export const machineState: MachineState = {
  esp32: 'ONLINE',
  wifi: 'CONNECTED',
  sensor: 'IDLE',
  ir1Sensor: 'IDLE',
  ir3Sensor: 'IDLE',
  cameraStatus: 'IDLE',
  lastScannedQr: null,
  lastScannedOrderId: null,
  trashCount: 0,
  pendingCommand: null,
  conveyor: 'RUNNING',
  robot: 'READY',
  motorRpm: 120,
  activeOrderId: null,
  activeOrderCity: null,
  activeOrderBin: null,
  cameraFps: 30,
  cameraResolution: '1920x1080 60Hz'
};

function nowSql(): string {
  return new Date().toISOString().replace('T', ' ').substring(0, 19);
}

export function getTrashCount(): number {
  try {
    const row = queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM trash_logs');
    return row?.cnt || 0;
  } catch {
    return machineState.trashCount || 0;
  }
}

export function getDestinationsList(): DestinationMapping[] {
  try {
    return query<DestinationMapping>('SELECT city, bin_label, 45 as servo_deflection_angle FROM destinations');
  } catch {
    return [];
  }
}

export function ensureOrderHardwareRecord(orderId: string): OrderHardwareState | null {
  const order = queryOne<{ id: string; destination_city: string; assigned_bin?: string | null }>(
    'SELECT id, destination_city, assigned_bin FROM orders WHERE id = ?',
    [orderId]
  );
  if (!order) return null;

  const existing = queryOne<OrderHardwareState>('SELECT * FROM order_hardware_state WHERE order_id = ?', [orderId]);
  if (existing) return existing;

  const firstItem = queryOne<{ name: string }>(
    `SELECT p.name FROM order_items oi JOIN products p ON oi.product_id = p.id WHERE oi.order_id = ? LIMIT 1`,
    [orderId]
  );
  const destinations = getDestinationsList();
  const binLabel = order.assigned_bin || resolveDestinationBin(order.destination_city, destinations);
  const qrPayload = buildOrderQrPayload({
    orderId: order.id,
    itemName: firstItem?.name || '12V 1A SMPS',
    destinationCity: order.destination_city,
    binLabel
  });
  const now = nowSql();

  run(
    `INSERT INTO order_hardware_state (order_id, qr_code_data, updated_at) VALUES (?, ?, ?)`,
    [orderId, qrPayload, now]
  );

  return queryOne<OrderHardwareState>('SELECT * FROM order_hardware_state WHERE order_id = ?', [orderId]);
}

export function initHardwareSimulator(io: SocketIOServer) {
  ioInstance = io;
  machineState.trashCount = getTrashCount();

  // Broadcast machine state every 2 seconds
  if (statusBroadcastInterval) clearInterval(statusBroadcastInterval);
  statusBroadcastInterval = setInterval(() => {
    if (machineState.conveyor === 'RUNNING') {
      machineState.motorRpm = Math.floor(118 + Math.random() * 6);
    } else {
      machineState.motorRpm = 0;
    }
    machineState.trashCount = getTrashCount();
    io.emit('machine:status', machineState);
  }, 2000);

  // Main automated conveyor processing loop (every 3.5 seconds for orders explicitly sent to ON_CONVEYOR without manual step)
  if (simulationInterval) clearInterval(simulationInterval);
  simulationInterval = setInterval(async () => {
    if (machineState.conveyor !== 'RUNNING') return;
    if (machineState.esp32 !== 'ONLINE' || machineState.wifi !== 'CONNECTED') return;
    if (isProcessingOrder) return;

    await processNextOrder();
  }, 3500);
}

export function getMachineState(): MachineState {
  machineState.trashCount = getTrashCount();
  return { ...machineState };
}

export function startConveyor() {
  machineState.conveyor = 'RUNNING';
  machineState.motorRpm = 120;
  if (machineState.robot === 'FAULT') machineState.robot = 'READY';
  ioInstance?.emit('machine:status', getMachineState());
  logMachineStatus();
}

export function stopConveyor() {
  machineState.conveyor = 'STOPPED';
  machineState.motorRpm = 0;
  ioInstance?.emit('machine:status', getMachineState());
  logMachineStatus();
}

export function pauseConveyor() {
  machineState.conveyor = 'PAUSED';
  machineState.motorRpm = 0;
  ioInstance?.emit('machine:status', getMachineState());
  logMachineStatus();
}

export function emergencyStop() {
  machineState.conveyor = 'EMERGENCY_STOPPED';
  machineState.motorRpm = 0;
  machineState.sensor = 'IDLE';
  machineState.ir1Sensor = 'IDLE';
  machineState.ir3Sensor = 'IDLE';
  machineState.robot = 'IDLE';
  isProcessingOrder = false;
  machineState.activeOrderId = null;

  const alertId = `alt-es-${Date.now()}`;
  const now = nowSql();
  run(
    `INSERT INTO alerts (id, type, severity, message, resolved, created_at)
     VALUES (?, 'MACHINE_OFFLINE', 'critical', 'EMERGENCY STOP BUTTON ENGAGED on Conveyor Floor 1. All motors halted.', 0, ?)`,
    [alertId, now]
  );

  ioInstance?.emit('alert:created', {
    id: alertId,
    type: 'MACHINE_OFFLINE',
    severity: 'critical',
    message: 'EMERGENCY STOP BUTTON ENGAGED on Conveyor Floor 1. All motors halted.',
    created_at: now
  });

  ioInstance?.emit('machine:status', getMachineState());
  logMachineStatus();
}

export function simulateFault(target: 'wifi' | 'sensor' | 'robot' | 'clear' | 'WIFI_DROP' | 'SENSOR_FAULT' | 'ROBOT_JAM' | 'NORMAL') {
  const now = nowSql();
  const normalized = target === 'NORMAL' ? 'clear' : target === 'WIFI_DROP' ? 'wifi' : target === 'SENSOR_FAULT' ? 'sensor' : target === 'ROBOT_JAM' ? 'robot' : target;

  if (normalized === 'clear') {
    machineState.wifi = 'CONNECTED';
    machineState.esp32 = 'ONLINE';
    machineState.sensor = 'IDLE';
    machineState.ir1Sensor = 'IDLE';
    machineState.ir3Sensor = 'IDLE';
    machineState.cameraStatus = 'IDLE';
    machineState.robot = 'READY';
    if (machineState.conveyor === 'EMERGENCY_STOPPED') machineState.conveyor = 'RUNNING';
    ioInstance?.emit('machine:status', getMachineState());
    return;
  }

  if (normalized === 'wifi') {
    machineState.wifi = machineState.wifi === 'CONNECTED' ? 'DISCONNECTED' : 'CONNECTED';
    if (machineState.wifi === 'DISCONNECTED') {
      const alertId = `alt-wf-${Date.now()}`;
      run(
        `INSERT INTO alerts (id, type, severity, message, resolved, created_at)
         VALUES (?, 'MACHINE_OFFLINE', 'warning', 'ESP32 Wi-Fi Signal Dropped on AP-Industrial-5GHz.', 0, ?)`,
        [alertId, now]
      );
      ioInstance?.emit('alert:created', { id: alertId, type: 'MACHINE_OFFLINE', severity: 'warning', message: 'ESP32 Wi-Fi Signal Dropped on AP-Industrial-5GHz.', created_at: now });
    }
  } else if (normalized === 'sensor') {
    machineState.sensor = 'ACTIVE';
    machineState.ir1Sensor = 'ACTIVE';
    const alertId = `alt-sn-${Date.now()}`;
    run(
      `INSERT INTO alerts (id, type, severity, message, resolved, created_at)
       VALUES (?, 'SORT_FAILED', 'warning', 'IR Sensor optical beam occluded or reflection threshold anomaly.', 0, ?)`,
      [alertId, now]
    );
    ioInstance?.emit('alert:created', { id: alertId, type: 'SORT_FAILED', severity: 'warning', message: 'IR Sensor optical beam occluded or reflection threshold anomaly.', created_at: now });
  } else if (normalized === 'robot') {
    machineState.robot = 'FAULT';
    const alertId = `alt-rb-${Date.now()}`;
    run(
      `INSERT INTO alerts (id, type, severity, message, resolved, created_at)
       VALUES (?, 'SORT_FAILED', 'critical', 'Robotic Arm Servo 3 Torque Limit Exceeded. Actuator paused.', 0, ?)`,
      [alertId, now]
    );
    ioInstance?.emit('alert:created', { id: alertId, type: 'SORT_FAILED', severity: 'critical', message: 'Robotic Arm Servo 3 Torque Limit Exceeded. Actuator paused.', created_at: now });
  }

  ioInstance?.emit('machine:status', getMachineState());
}

function findNextTargetOrder(preferredOrderId?: string): { id: string; destination_city: string; status: string } | null {
  if (preferredOrderId) {
    return queryOne<{ id: string; destination_city: string; status: string }>(
      'SELECT id, destination_city, status FROM orders WHERE id = ?',
      [preferredOrderId]
    );
  }
  if (machineState.activeOrderId) {
    const active = queryOne<{ id: string; destination_city: string; status: string }>(
      "SELECT id, destination_city, status FROM orders WHERE id = ? AND status NOT IN ('CANCELLED', 'DELIVERED')",
      [machineState.activeOrderId]
    );
    if (active) return active;
  }
  return queryOne<{ id: string; destination_city: string; status: string }>(
    "SELECT id, destination_city, status FROM orders WHERE status IN ('ON_CONVEYOR', 'DETECTED', 'PACKED', 'PICKING', 'CONFIRMED') ORDER BY created_at DESC LIMIT 1"
  );
}

// ==========================================
// STAGE 1: IR SENSOR 1 DETECTION
// ==========================================
export function triggerIr1Sensor(preferredOrderId?: string) {
  const order = findNextTargetOrder(preferredOrderId);
  if (!order) {
    return { success: false, error: 'No active order found in queue for IR Sensor 1.' };
  }

  const hw = ensureOrderHardwareRecord(order.id);
  const destinations = getDestinationsList();
  const assignedBin = resolveDestinationBin(order.destination_city, destinations);
  const now = nowSql();

  run(
    `UPDATE order_hardware_state SET ir1_detected = 1, ir1_at = COALESCE(ir1_at, ?), updated_at = ? WHERE order_id = ?`,
    [now, now, order.id]
  );

  // Move order into ON_CONVEYOR (if earlier) and record patch note
  if (['PLACED', 'CONFIRMED', 'PICKING', 'PICKED', 'PACKING', 'PACKED'].includes(order.status)) {
    transitionOrderStatus(
      order.id,
      'ON_CONVEYOR',
      'IR Sensor 1 detected box: Order dispatched to conveyor & patched',
      ioInstance,
      true
    );
  } else {
    const histId = `hist-ir1-${order.id}-${Date.now()}`;
    run(
      'INSERT INTO order_status_history (id, order_id, status, note, changed_at) VALUES (?, ?, ?, ?, ?)',
      [histId, order.id, order.status, 'IR Sensor 1 detected box: Order dispatched & patched', now]
    );
  }

  machineState.activeOrderId = order.id;
  machineState.activeOrderCity = order.destination_city;
  machineState.activeOrderBin = assignedBin;
  machineState.ir1Sensor = 'ACTIVE';
  machineState.sensor = 'ACTIVE';
  machineState.cameraStatus = 'SCANNING';
  machineState.esp32 = 'ONLINE';
  machineState.wifi = 'CONNECTED';

  const updatedHw = queryOne<OrderHardwareState>('SELECT * FROM order_hardware_state WHERE order_id = ?', [order.id]);

  ioInstance?.emit('sensor:triggered', { sensor: 'IR1', orderId: order.id, timestamp: now });
  ioInstance?.emit('hardware:ir1_detected', {
    orderId: order.id,
    city: order.destination_city,
    assignedBin,
    qrCodeData: hw?.qr_code_data,
    timestamp: now
  });
  ioInstance?.emit('hardware:pipeline_updated', { orderId: order.id, hardware: updatedHw });
  ioInstance?.emit('machine:status', getMachineState());

  return {
    success: true,
    orderId: order.id,
    assignedBin,
    hardware: updatedHw,
    machineState: getMachineState()
  };
}

// ==========================================
// STAGE 2: CAMERA QR CODE SCANNER & TRASH HANDLING
// ==========================================
export function processCameraQrScan(qrData?: string | null, preferredOrderId?: string) {
  const now = nowSql();
  const parsed = parseQrPayload(qrData);

  // Case A: Empty box / No QR code -> Trash Product Count & Cancel
  if (parsed.isEmptyOrMissing) {
    const targetOrderId = preferredOrderId || machineState.activeOrderId || null;
    const trashId = `trash-${Date.now()}`;

    run(
      `INSERT INTO trash_logs (id, order_id, reason, assigned_bin, detected_at) VALUES (?, ?, ?, 'BOX D', ?)`,
      [trashId, targetOrderId, parsed.reason || 'NO_QR_CODE', now]
    );

    if (targetOrderId) {
      ensureOrderHardwareRecord(targetOrderId);
      run(
        `UPDATE order_hardware_state
         SET camera_scanned = 1, qr_verified = 0, is_trashed = 1, scanned_qr_text = 'NO_QR_DETECTED', camera_at = ?, updated_at = ?
         WHERE order_id = ?`,
        [now, now, targetOrderId]
      );
      run(`UPDATE orders SET assigned_bin = 'BOX D' WHERE id = ?`, [targetOrderId]);
      transitionOrderStatus(
        targetOrderId,
        'CANCELLED',
        'Empty / No-QR box detected by camera: Counted as Trash Product & Cancelled (routed to BOX D)',
        ioInstance,
        true
      );
    }

    const alertId = `alt-trash-${Date.now()}`;
    const msg = targetOrderId
      ? `No QR Code on parcel (${targetOrderId})! Counted as Trash Product, routed to BOX D (Disposal) & Cancelled.`
      : `Empty / No-QR box detected at Camera Zone! Counted as Trash Product and routed to BOX D (Disposal).`;

    run(
      `INSERT INTO alerts (id, type, severity, message, resolved, created_at) VALUES (?, 'SORT_FAILED', 'warning', ?, 0, ?)`,
      [alertId, msg, now]
    );

    const trashCount = getTrashCount();
    const servoAngle = getServoAngleForBin('BOX D', getDestinationsList());

    machineState.cameraStatus = 'NO_QR_ALERT';
    machineState.lastScannedQr = 'NO_QR';
    machineState.lastScannedOrderId = targetOrderId;
    machineState.activeOrderBin = 'BOX D';
    machineState.trashCount = trashCount;
    machineState.ir1Sensor = 'IDLE';
    machineState.pendingCommand = {
      command: 'ROUTE_TO_TRASH',
      orderId: targetOrderId,
      targetBin: 'BOX D',
      servoAngle,
      updatedAt: now
    };

    const updatedHw = targetOrderId
      ? queryOne<OrderHardwareState>('SELECT * FROM order_hardware_state WHERE order_id = ?', [targetOrderId])
      : null;

    ioInstance?.emit('alert:created', {
      id: alertId,
      type: 'SORT_FAILED',
      severity: 'warning',
      message: msg,
      created_at: now
    });
    ioInstance?.emit('hardware:trash_detected', {
      id: trashId,
      orderId: targetOrderId,
      reason: 'NO_QR_CODE',
      assignedBin: 'BOX D',
      trashCount,
      timestamp: now
    });
    ioInstance?.emit('hardware:pipeline_updated', { orderId: targetOrderId, hardware: updatedHw, trashCount });
    ioInstance?.emit('machine:status', getMachineState());

    return {
      success: true,
      trashed: true,
      orderId: targetOrderId,
      assignedBin: 'BOX D',
      servoAngle,
      trashCount,
      message: msg,
      hardware: updatedHw,
      machineState: getMachineState()
    };
  }

  // Case B: Invalid QR format (not empty marker, but unparseable)
  if (!parsed.valid || !parsed.orderId) {
    return {
      success: false,
      trashed: false,
      error: `Unrecognized QR format: "${parsed.raw}". Expected PF|<ORDER_ID>|<ITEM>|<CITY>|<BIN> or Order ID.`
    };
  }

  // Case C: Valid QR code — match order and verify
  const order = queryOne<{ id: string; destination_city: string; status: string }>(
    'SELECT id, destination_city, status FROM orders WHERE id = ?',
    [parsed.orderId]
  );

  if (!order) {
    return {
      success: false,
      trashed: false,
      error: `QR references unknown Order ID: ${parsed.orderId}`
    };
  }

  if (preferredOrderId && preferredOrderId !== order.id) {
    return {
      success: false,
      trashed: false,
      error: `QR mismatch: Scanned ${order.id}, expected ${preferredOrderId}.`
    };
  }

  const hw = ensureOrderHardwareRecord(order.id);
  const destinations = getDestinationsList();
  const assignedBin = parsed.binLabel || resolveDestinationBin(order.destination_city, destinations);
  const servoAngle = getServoAngleForBin(assignedBin, destinations);

  run(
    `UPDATE order_hardware_state
     SET ir1_detected = 1,
         ir1_at = COALESCE(ir1_at, ?),
         camera_scanned = 1,
         qr_verified = 1,
         is_trashed = 0,
         scanned_qr_text = ?,
         camera_at = ?,
         updated_at = ?
     WHERE order_id = ?`,
    [now, parsed.raw, now, now, order.id]
  );

  run(`UPDATE orders SET assigned_bin = ? WHERE id = ?`, [assignedBin, order.id]);
  if (!['SORTED', 'DISPATCHED', 'DELIVERED'].includes(order.status)) {
    transitionOrderStatus(
      order.id,
      'DETECTED',
      `Camera scanned & verified QR (${parsed.raw}) -> Target ${assignedBin}`,
      ioInstance,
      true
    );
  }

  machineState.activeOrderId = order.id;
  machineState.activeOrderCity = order.destination_city;
  machineState.activeOrderBin = assignedBin;
  machineState.cameraStatus = 'VERIFIED';
  machineState.lastScannedQr = parsed.raw;
  machineState.lastScannedOrderId = order.id;
  machineState.ir1Sensor = 'IDLE';
  machineState.sensor = 'ACTIVE';
  machineState.pendingCommand = {
    command: 'SORT_TO_BIN',
    orderId: order.id,
    targetBin: assignedBin,
    servoAngle,
    updatedAt: now
  };

  const updatedHw = queryOne<OrderHardwareState>('SELECT * FROM order_hardware_state WHERE order_id = ?', [order.id]);

  ioInstance?.emit('camera:frame', {
    orderId: order.id,
    timestamp: Date.now(),
    destinationCity: order.destination_city,
    dimensions: '22x16x8 cm',
    barcode: parsed.raw,
    verified: true
  });
  ioInstance?.emit('hardware:qr_verified', {
    orderId: order.id,
    qrData: parsed.raw,
    itemName: parsed.itemName || '12V 1A SMPS',
    destinationCity: order.destination_city,
    assignedBin,
    servoAngle,
    timestamp: now
  });
  ioInstance?.emit('hardware:pipeline_updated', { orderId: order.id, hardware: updatedHw });
  ioInstance?.emit('machine:status', getMachineState());

  return {
    success: true,
    trashed: false,
    verified: true,
    orderId: order.id,
    qrData: hw?.qr_code_data || parsed.raw,
    destinationCity: order.destination_city,
    assignedBin,
    servoAngle,
    hardware: updatedHw,
    machineState: getMachineState()
  };
}

// ==========================================
// STAGE 3 & 4: IR SENSOR 3 + ROBO ARM PICK & SORT
// ==========================================
export async function triggerIr3Sensor(preferredOrderId?: string, autoSort = true) {
  const order = findNextTargetOrder(preferredOrderId);
  if (!order) {
    return { success: false, error: 'No active parcel found for IR Sensor 3.' };
  }

  const hw = ensureOrderHardwareRecord(order.id);
  const destinations = getDestinationsList();
  const assignedBin = hw?.is_trashed
    ? 'BOX D'
    : resolveDestinationBin(order.destination_city, destinations);
  const servoAngle = getServoAngleForBin(assignedBin, destinations);
  const now = nowSql();

  run(
    `UPDATE order_hardware_state
     SET ir3_detected = 1, ir3_at = COALESCE(ir3_at, ?), updated_at = ?
     WHERE order_id = ?`,
    [now, now, order.id]
  );

  if (order.status !== 'CANCELLED' && !['SORTED', 'DISPATCHED', 'DELIVERED'].includes(order.status)) {
    transitionOrderStatus(
      order.id,
      'SORTING',
      `IR Sensor 3 detected parcel at Pick Zone: Order dispatched to Robo Arm -> ${assignedBin}`,
      ioInstance,
      true
    );
  }

  machineState.activeOrderId = order.id;
  machineState.activeOrderCity = order.destination_city;
  machineState.activeOrderBin = assignedBin;
  machineState.ir3Sensor = 'ACTIVE';
  machineState.sensor = 'ACTIVE';
  machineState.robot = 'BUSY';
  machineState.pendingCommand = {
    command: hw?.is_trashed ? 'ROUTE_TO_TRASH' : 'SORT_TO_BIN',
    orderId: order.id,
    targetBin: assignedBin,
    servoAngle,
    updatedAt: now
  };

  const updatedHw = queryOne<OrderHardwareState>('SELECT * FROM order_hardware_state WHERE order_id = ?', [order.id]);

  ioInstance?.emit('sensor:triggered', { sensor: 'IR3', orderId: order.id, timestamp: now });
  ioInstance?.emit('hardware:ir3_detected', {
    orderId: order.id,
    assignedBin,
    servoAngle,
    timestamp: now
  });
  ioInstance?.emit('robot:action', { orderId: order.id, action: 'PICKING', targetBin: assignedBin, servoAngle });
  ioInstance?.emit('hardware:pipeline_updated', { orderId: order.id, hardware: updatedHw });
  ioInstance?.emit('machine:status', getMachineState());

  if (autoSort && machineState.robot !== ('FAULT' as any)) {
    const sortRes = await executeRobotSort(order.id, assignedBin, 'SUCCESS', 800);
    return {
      ...sortRes,
      ir3Detected: true
    };
  }

  return {
    success: true,
    ir3Detected: true,
    orderId: order.id,
    assignedBin,
    servoAngle,
    command: machineState.pendingCommand,
    hardware: updatedHw,
    machineState: getMachineState()
  };
}

export async function executeRobotSort(
  preferredOrderId?: string,
  overrideBin?: string,
  result: 'SUCCESS' | 'FAILED' = 'SUCCESS',
  animationDelayMs = 300
) {
  const order = findNextTargetOrder(preferredOrderId);
  if (!order) {
    return { success: false, error: 'No parcel found for Robo Arm sort.' };
  }

  const hw = ensureOrderHardwareRecord(order.id);
  const destinations = getDestinationsList();
  const assignedBin = overrideBin || (hw?.is_trashed ? 'BOX D' : resolveDestinationBin(order.destination_city, destinations));
  const servoAngle = getServoAngleForBin(assignedBin, destinations);

  if (animationDelayMs > 0) {
    ioInstance?.emit('robot:action', { orderId: order.id, action: 'MOVING', targetBin: assignedBin, servoAngle });
    await sleep(Math.min(animationDelayMs, 600));
    ioInstance?.emit('robot:action', { orderId: order.id, action: 'PLACING', targetBin: assignedBin, servoAngle });
    await sleep(Math.min(animationDelayMs, 600));
  }

  const now = nowSql();
  const durationMs = 1350 + Math.floor(Math.random() * 200);

  if (result === 'FAILED' || (machineState.robot as any) === 'FAULT') {
    run(
      `INSERT INTO sorting_logs (id, order_id, detected_at, destination_city, assigned_bin, sort_result, duration_ms)
       VALUES (?, ?, ?, ?, ?, 'FAILED', ?)`,
      [`sort-fail-${Date.now()}`, order.id, now, order.destination_city, assignedBin, durationMs]
    );
    ioInstance?.emit('sorting:completed', { orderId: order.id, bin: assignedBin, result: 'FAILED', durationMs });
    return { success: false, error: 'Robot arm in FAULT state.' };
  }

  run(
    `UPDATE order_hardware_state
     SET ir3_detected = 1,
         ir3_at = COALESCE(ir3_at, ?),
         robo_sorted = 1,
         robo_at = ?,
         updated_at = ?
     WHERE order_id = ?`,
    [now, now, now, order.id]
  );

  const logId = `sort-${order.id}-${Date.now()}`;
  run(
    `INSERT INTO sorting_logs (id, order_id, detected_at, destination_city, assigned_bin, sort_result, duration_ms)
     VALUES (?, ?, ?, ?, ?, 'SUCCESS', ?)`,
    [logId, order.id, now, order.destination_city, assignedBin, durationMs]
  );

  run(`UPDATE orders SET assigned_bin = ? WHERE id = ?`, [assignedBin, order.id]);

  if (order.status !== 'CANCELLED') {
    transitionOrderStatus(
      order.id,
      'SORTED',
      `Robo Arm picked & placed parcel into ${assignedBin} (${order.destination_city}, Servo ${servoAngle}°)`,
      ioInstance,
      true
    );
    transitionOrderStatus(
      order.id,
      'DISPATCHED',
      `Order dispatched into ${assignedBin} for ${order.destination_city}`,
      ioInstance,
      true
    );
  }

  const sortLog = {
    id: logId,
    order_id: order.id,
    detected_at: now,
    destination_city: order.destination_city,
    assigned_bin: assignedBin,
    sort_result: 'SUCCESS' as const,
    duration_ms: durationMs
  };

  machineState.robot = 'READY';
  machineState.ir3Sensor = 'IDLE';
  machineState.sensor = 'IDLE';
  machineState.activeOrderId = null;
  machineState.activeOrderCity = null;
  machineState.activeOrderBin = null;
  machineState.pendingCommand = {
    command: 'WAIT',
    orderId: null,
    targetBin: null,
    servoAngle: 0,
    updatedAt: now
  };

  const updatedHw = queryOne<OrderHardwareState>('SELECT * FROM order_hardware_state WHERE order_id = ?', [order.id]);

  ioInstance?.emit('robot:action', { orderId: order.id, action: 'DONE', targetBin: assignedBin, servoAngle, log: sortLog });
  ioInstance?.emit('robot:action', { orderId: order.id, action: 'SORT_COMPLETE', targetBin: assignedBin, log: sortLog });
  ioInstance?.emit('sorting:completed', { orderId: order.id, bin: assignedBin, result: 'SUCCESS', durationMs });
  ioInstance?.emit('hardware:pipeline_updated', { orderId: order.id, hardware: updatedHw });
  ioInstance?.emit('machine:status', getMachineState());

  return {
    success: true,
    orderId: order.id,
    assignedBin,
    servoAngle,
    durationMs,
    hardware: updatedHw,
    machineState: getMachineState()
  };
}

// ==========================================
// AUTOMATED CONVEYOR BELT LOOP (when user drops parcel onto belt)
// ==========================================
async function processNextOrder() {
  const order = queryOne<{ id: string; destination_city: string }>(
    "SELECT id, destination_city FROM orders WHERE status = 'ON_CONVEYOR' ORDER BY updated_at ASC LIMIT 1"
  );

  if (!order) return;

  // Check if order is already awaiting manual step via hardware API (only auto-run if not already mid-manual-step or if placed in ON_CONVEYOR)
  const existingHw = ensureOrderHardwareRecord(order.id);
  if (existingHw && existingHw.ir1_detected && !existingHw.qr_verified && !existingHw.robo_sorted) {
    // Already triggered via IR1 manually — let camera/IR3 steps proceed or wait briefly
    return;
  }

  isProcessingOrder = true;
  try {
    // 1. IR Sensor 1 detects box
    triggerIr1Sensor(order.id);
    await sleep(1200);

    if (machineState.conveyor !== 'RUNNING') return;

    // 2. Camera scans and verifies QR code
    const qrText = existingHw?.qr_code_data || buildOrderQrPayload({
      orderId: order.id,
      itemName: '12V 1A SMPS',
      destinationCity: order.destination_city,
      binLabel: resolveDestinationBin(order.destination_city, getDestinationsList())
    });
    processCameraQrScan(qrText, order.id);
    await sleep(1200);

    if (machineState.conveyor !== 'RUNNING') return;

    // 3. IR Sensor 3 detects box & Robo Arm sorts it
    await triggerIr3Sensor(order.id, true);
  } finally {
    isProcessingOrder = false;
  }
}

export function updateOrderStatus(orderId: string, newStatus: string, note?: string) {
  transitionOrderStatus(orderId, newStatus, note || `Status updated to ${newStatus}`, ioInstance, true);
}

function logMachineStatus() {
  const logId = `msl-${Date.now()}`;
  run(
    `INSERT INTO machine_status_log (id, esp32_status, wifi_status, sensor_status, conveyor_status, robot_status)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [logId, machineState.esp32, machineState.wifi, machineState.sensor, machineState.conveyor, machineState.robot]
  );
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
