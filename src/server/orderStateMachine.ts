import { queryOne, run } from './db';
import { Server as SocketIOServer } from 'socket.io';

export type OrderStatus =
  | 'ORDER_PLACED'
  | 'PLACED'
  | 'CONFIRMED'
  | 'OPERATOR_QUEUE'
  | 'PICKING'
  | 'PICKED'
  | 'QR_GENERATED'
  | 'QR_ATTACHED'
  | 'PACKING'
  | 'PACKED'
  | 'CONVEYOR_READY'
  | 'ON_CONVEYOR'
  | 'CONVEYOR_QUEUED'
  | 'IR1_DETECTED'
  | 'QR_SCANNING'
  | 'SCANNING'
  | 'QR_VERIFIED'
  | 'SCANNED'
  | 'ROUTE_IDENTIFIED'
  | 'DETECTED'
  | 'AT_PICK_POINT'
  | 'ROBOT_READY'
  | 'ROBOT_COMMAND_ACCEPTED'
  | 'ROBOT_PICKING'
  | 'ROBOT_MOVING_TO_BIN'
  | 'ROBOT_PLACING'
  | 'SORTING'
  | 'SORTED'
  | 'COMPLETED'
  | 'EXCEPTION'
  | 'REJECTED'
  | 'DISPOSAL'
  | 'DISPOSED'
  | 'DISPATCHED'
  | 'DELIVERED'
  | 'CANCELLED'
  | 'RETURN_REQUESTED';

const VALID_TRANSITIONS: Record<string, string[]> = {
  ORDER_PLACED: ['CONFIRMED', 'OPERATOR_QUEUE', 'PICKING', 'CANCELLED'],
  PLACED: ['CONFIRMED', 'OPERATOR_QUEUE', 'CANCELLED'],
  CONFIRMED: ['OPERATOR_QUEUE', 'PICKING', 'PICKED', 'QR_GENERATED', 'PACKING', 'PACKED', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  OPERATOR_QUEUE: ['PICKING', 'PICKED', 'QR_GENERATED', 'PACKING', 'PACKED', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  PICKING: ['PICKED', 'QR_GENERATED', 'PACKING', 'PACKED', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  PICKED: ['QR_GENERATED', 'QR_ATTACHED', 'PACKING', 'PACKED', 'CONVEYOR_READY', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  QR_GENERATED: ['QR_ATTACHED', 'PACKING', 'PACKED', 'CONVEYOR_READY', 'ON_CONVEYOR', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  QR_ATTACHED: ['PACKED', 'CONVEYOR_READY', 'ON_CONVEYOR', 'IR1_DETECTED', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  PACKING: ['PACKED', 'QR_GENERATED', 'QR_ATTACHED', 'CONVEYOR_READY', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  PACKED: ['QR_GENERATED', 'QR_ATTACHED', 'CONVEYOR_READY', 'ON_CONVEYOR', 'CONVEYOR_QUEUED', 'IR1_DETECTED', 'QR_SCANNING', 'SCANNING', 'QR_VERIFIED', 'SCANNED', 'EXCEPTION', 'DISPOSAL', 'DISPOSED'],
  CONVEYOR_READY: ['ON_CONVEYOR', 'CONVEYOR_QUEUED', 'IR1_DETECTED', 'QR_SCANNING', 'SCANNING', 'QR_VERIFIED', 'SCANNED', 'EXCEPTION', 'DISPOSAL', 'DISPOSED'],
  CONVEYOR_QUEUED: ['ON_CONVEYOR', 'IR1_DETECTED', 'QR_SCANNING', 'SCANNING', 'DETECTED', 'EXCEPTION', 'DISPOSAL', 'DISPOSED'],
  ON_CONVEYOR: ['IR1_DETECTED', 'QR_SCANNING', 'SCANNING', 'QR_VERIFIED', 'SCANNED', 'ROUTE_IDENTIFIED', 'DETECTED', 'AT_PICK_POINT', 'SORTING', 'EXCEPTION', 'REJECTED', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  IR1_DETECTED: ['QR_SCANNING', 'SCANNING', 'QR_VERIFIED', 'SCANNED', 'ROUTE_IDENTIFIED', 'EXCEPTION', 'REJECTED', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  QR_SCANNING: ['QR_VERIFIED', 'SCANNED', 'ROUTE_IDENTIFIED', 'EXCEPTION', 'REJECTED', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  SCANNING: ['QR_VERIFIED', 'SCANNED', 'ROUTE_IDENTIFIED', 'EXCEPTION', 'REJECTED', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  ROUTE_IDENTIFIED: ['QR_VERIFIED', 'SCANNED', 'DETECTED', 'AT_PICK_POINT', 'ROBOT_READY', 'SORTING', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  QR_VERIFIED: ['SCANNED', 'ROUTE_IDENTIFIED', 'DETECTED', 'AT_PICK_POINT', 'ROBOT_READY', 'SORTING', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  SCANNED: ['QR_VERIFIED', 'ROUTE_IDENTIFIED', 'DETECTED', 'AT_PICK_POINT', 'ROBOT_READY', 'SORTING', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  DETECTED: ['AT_PICK_POINT', 'ROBOT_READY', 'ROBOT_COMMAND_ACCEPTED', 'SORTING', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  AT_PICK_POINT: ['ROBOT_READY', 'ROBOT_COMMAND_ACCEPTED', 'SORTING', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  ROBOT_READY: ['ROBOT_COMMAND_ACCEPTED', 'ROBOT_PICKING', 'SORTING', 'EXCEPTION', 'DISPOSAL', 'DISPOSED'],
  ROBOT_COMMAND_ACCEPTED: ['ROBOT_PICKING', 'ROBOT_MOVING_TO_BIN', 'ROBOT_PLACING', 'SORTING', 'SORTED', 'EXCEPTION', 'DISPOSAL', 'DISPOSED'],
  ROBOT_PICKING: ['ROBOT_MOVING_TO_BIN', 'ROBOT_PLACING', 'SORTED', 'EXCEPTION', 'DISPOSAL', 'DISPOSED'],
  ROBOT_MOVING_TO_BIN: ['ROBOT_PLACING', 'SORTED', 'EXCEPTION', 'DISPOSAL', 'DISPOSED'],
  ROBOT_PLACING: ['SORTED', 'COMPLETED', 'EXCEPTION', 'DISPOSAL', 'DISPOSED'],
  SORTING: ['ROBOT_PICKING', 'ROBOT_MOVING_TO_BIN', 'ROBOT_PLACING', 'SORTED', 'COMPLETED', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED', 'CONFIRMED'],
  SORTED: ['COMPLETED', 'DISPATCHED'],
  COMPLETED: ['DISPATCHED'],
  EXCEPTION: ['CONFIRMED', 'PICKING', 'PACKING', 'PACKED', 'CONVEYOR_READY', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  REJECTED: ['CONFIRMED', 'PACKING', 'PACKED', 'EXCEPTION', 'DISPOSAL', 'DISPOSED', 'CANCELLED'],
  DISPOSAL: ['DISPOSED', 'CONFIRMED', 'PACKED', 'CANCELLED'],
  DISPOSED: ['CONFIRMED', 'CANCELLED', 'PACKED'],
  DISPATCHED: ['DELIVERED'],
  DELIVERED: ['RETURN_REQUESTED'],
  CANCELLED: [],
  RETURN_REQUESTED: []
};

export function isValidTransition(currentStatus: string, targetStatus: string, isAdmin = false): boolean {
  if (isAdmin) return true; // Admin override permitted
  if (currentStatus === targetStatus) return true;
  const allowed = VALID_TRANSITIONS[currentStatus] || [];
  return allowed.includes(targetStatus);
}

export function transitionOrderStatus(
  orderId: string,
  newStatus: string,
  note: string,
  io?: SocketIOServer | null,
  isAdmin = false,
  changedBy?: string
): { success: boolean; error?: string; oldStatus?: string } {
  const current = queryOne<{ status: string }>("SELECT status FROM orders WHERE id = ?", [orderId]);
  if (!current) {
    return { success: false, error: `Order ${orderId} not found` };
  }

  const oldStatus = current.status;
  if (!isValidTransition(oldStatus, newStatus, isAdmin)) {
    return {
      success: false,
      error: `Invalid status transition from ${oldStatus} to ${newStatus}.`,
      oldStatus
    };
  }

  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  run("UPDATE orders SET status = ?, updated_at = ? WHERE id = ?", [newStatus, now, orderId]);

  const histId = `hist-${orderId}-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  run(
    "INSERT INTO order_status_history (id, order_id, status, note, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?)",
    [histId, orderId, newStatus, note || `Transitioned to ${newStatus}`, changedBy || null, now]
  );

  if (io) {
    const payload = {
      orderId,
      oldStatus,
      newStatus,
      status: newStatus,
      note: note || '',
      timestamp: now,
      changedAt: now
    };
    io.emit('order:status_changed', payload);
    io.emit('order:status:changed', payload);
  }

  return { success: true, oldStatus };
}
