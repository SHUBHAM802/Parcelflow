import crypto from 'crypto';
import type { Server as SocketIOServer } from 'socket.io';
import { query, queryOne, run } from '../db';

export type AuditEventType =
  | 'ORDER_CREATED'
  | 'PACKING_STARTED'
  | 'BARCODE_VERIFIED'
  | 'ORDER_PACKED'
  | 'ORDER_DISPOSED'
  | 'LABEL_GENERATED'
  | 'LABEL_PRINTED'
  | 'LABEL_REPRINTED'
  | 'PARCEL_DETECTED'
  | 'SCAN_ACCEPTED'
  | 'SCAN_REJECTED'
  | 'DESTINATION_RESOLVED'
  | 'ROUTE_COMMAND_SENT'
  | 'ESP32_ACK_RECEIVED'
  | 'SORT_COMPLETED'
  | 'DISPOSAL_RECORDED'
  | 'STOCK_ADJUSTED'
  | 'HARDWARE_INVENTORY_UPDATED'
  | 'ALERT_CREATED'
  | 'ALERT_READ'
  | 'ALERT_RESOLVED'
  | 'HARDWARE_COMMAND'
  | 'CAMERA_DISCONNECTED'
  | 'CALIBRATION_UPDATED';

export interface RecordAuditInput {
  eventType: AuditEventType | string;
  actor: string;
  actorRole?: string | null;
  source: string;
  orderId?: string | null;
  binCode?: string | null;
  productId?: string | null;
  details: string;
}

export function nowSqlUtc(): string {
  return new Date().toISOString().replace('T', ' ').substring(0, 19);
}

export function recordAudit(input: RecordAuditInput): string {
  const id = `aud-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const timestamp = nowSqlUtc();
  run(
    `INSERT INTO audit_logs (id, timestamp, event_type, actor, actor_role, source, order_id, bin_code, product_id, details)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      timestamp,
      input.eventType,
      input.actor,
      input.actorRole ?? null,
      input.source,
      input.orderId ?? null,
      input.binCode ?? null,
      input.productId ?? null,
      input.details
    ]
  );
  return id;
}

export interface CreateSystemAlertInput {
  type:
    | 'DISPOSAL_DETECTED'
    | 'LOW_STOCK'
    | 'OUT_OF_STOCK'
    | 'CAMERA_DISCONNECTED'
    | 'HARDWARE_ERROR'
    | 'MACHINE_OFFLINE'
    | 'SENSOR_FAULT'
    | 'SORT_FAILED'
    | 'SCAN_TIMEOUT'
    | string;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  orderId?: string | null;
  productId?: string | null;
  dedupeKey?: string | null;
  metadata?: Record<string, unknown> | null;
  io?: SocketIOServer | null;
}

export function createSystemAlert(input: CreateSystemAlertInput): { id: string; created: boolean } {
  if (input.dedupeKey) {
    const existing = queryOne<{ id: string; message: string; severity: string }>(
      `SELECT id, message, severity FROM alerts WHERE resolved = 0 AND dedupe_key = ? LIMIT 1`,
      [input.dedupeKey]
    );
    if (existing) {
      if (existing.message !== input.message || existing.severity !== input.severity) {
        run(
          `UPDATE alerts SET message = ?, severity = ?, metadata_json = ? WHERE id = ?`,
          [input.message, input.severity, input.metadata ? JSON.stringify(input.metadata) : null, existing.id]
        );
      }
      return { id: existing.id, created: false };
    }
  }

  const id = `alt-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const now = nowSqlUtc();
  run(
    `INSERT INTO alerts (id, type, severity, message, resolved, is_read, order_id, product_id, dedupe_key, metadata_json, created_at)
     VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`,
    [
      id,
      input.type,
      input.severity,
      input.message,
      input.orderId ?? null,
      input.productId ?? null,
      input.dedupeKey ?? null,
      input.metadata ? JSON.stringify(input.metadata) : null,
      now
    ]
  );

  const unreadCount = getUnreadAlertCount();
  input.io?.emit('alert:created', {
    id,
    type: input.type,
    severity: input.severity,
    message: input.message,
    resolved: 0,
    is_read: 0,
    order_id: input.orderId ?? null,
    product_id: input.productId ?? null,
    created_at: now,
    unreadCount
  });

  return { id, created: true };
}

export function resolveAlertsByDedupeKey(dedupeKey: string, actor = 'system'): number {
  const open = query<{ id: string }>(
    `SELECT id FROM alerts WHERE resolved = 0 AND dedupe_key = ?`,
    [dedupeKey]
  );
  if (open.length === 0) return 0;
  const now = nowSqlUtc();
  run(
    `UPDATE alerts SET resolved = 1, is_read = 1, resolved_at = ?, resolved_by = ? WHERE resolved = 0 AND dedupe_key = ?`,
    [now, actor, dedupeKey]
  );
  return open.length;
}

export function getUnreadAlertCount(): number {
  const row = queryOne<{ cnt: number }>(
    `SELECT COUNT(*) as cnt FROM alerts WHERE resolved = 0 AND is_read = 0`
  );
  return row?.cnt || 0;
}
