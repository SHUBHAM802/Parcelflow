import crypto from 'crypto';
import { query, queryOne, run, transaction } from '../db';
import { getConfig, isSingleParcelMode } from '../config';
import { verifyLabelPayload, resolveRoutingBin, createOrGetLabel } from './labelService';
import { transitionOrderStatus } from '../orderStateMachine';
import { clearScanTimeoutTimer, isArmBridgeOnline, hasConfirmedBoxAtStation, getPipelineSnapshot } from './hardwareService';
import { createSystemAlert, nowSqlUtc, recordAudit } from './auditService';
import {
  DISPOSAL_BIN,
  FIXED_DESTINATION_QR_LABELS,
  getCanonicalBinByCode,
  normalizeFixedDestinationPayload,
  resolveSortableBinForDestination
} from '../../shared/bins';
import {
  DestinationVerificationCandidateOrder,
  DestinationVerificationState,
  DestinationVerificationStatus,
  FixedDestinationLabelCard
} from '../../types';
import { Server as SocketIOServer } from 'socket.io';

export type ScanResult =
  | 'ACCEPTED'
  | 'DUPLICATE'
  | 'INVALID_FORMAT'
  | 'BAD_CHECKSUM'
  | 'UNKNOWN_PARCEL'
  | 'WRONG_STATE'
  | 'BUSY'
  | 'DISPOSABLE_FALLBACK'
  | 'REJECTED';

export interface ScanRequest {
  payload: string;
  source: 'browser_camera' | 'python_camera' | 'manual' | 'simulator';
  orderId?: string;
  decodeMs?: number;
  deviceId?: string;
  operatorId?: string;
  operatorName?: string;
  boxPresent?: boolean;
}

export interface ScanResponse {
  result: ScanResult;
  parcelId?: string;
  orderId?: string;
  productSummary?: string | null;
  bin?: { number: number; label: string; category?: string; routeCode?: string };
  state?: string;
  dispatchState?: 'ROUTE_REQUESTED' | 'ROUTE_REQUESTED_HARDWARE_OFFLINE' | 'COMMAND_QUEUED' | 'DISPOSED' | 'REJECTED';
  bridgeOnline?: boolean;
  commandId?: string;
  verificationStatus?: DestinationVerificationStatus;
  expectedDestination?: string;
  expectedCode?: string;
  scannedDestination?: string;
  scannedCode?: string;
  message: string;
}

function resolveProductSummary(orderId?: string | null): string | null {
  if (!orderId) return null;
  const rows = query<{ name: string; quantity: number }>(
    `SELECT p.name, oi.quantity
     FROM order_items oi
     JOIN products p ON oi.product_id = p.id
     WHERE oi.order_id = ?
     ORDER BY oi.id ASC`,
    [orderId]
  );
  if (!rows || rows.length === 0) return null;
  if (rows.length === 1) return `${rows[0].name} (×${rows[0].quantity})`;
  return `${rows[0].name} (×${rows[0].quantity}) + ${rows.length - 1} more`;
}

export interface DisposalInput {
  orderId?: string | null;
  parcelId?: string | null;
  source: 'PACKING_TABLE' | 'CONVEYOR_NO_QR' | 'CONVEYOR_INVALID_QR' | 'MANUAL';
  reason: string;
  rawPayload?: string | null;
  operatorId?: string | null;
  actorName?: string;
  deviceId?: string | null;
  dispatchArm?: boolean;
}

export function recordDisposalEvent(input: DisposalInput, io?: SocketIOServer | null) {
  const now = nowSqlUtc();
  const cfg = getConfig();
  const bridgeOnline = cfg.HARDWARE_MODE === 'simulator' || isArmBridgeOnline();

  return transaction(() => {
    const disposalBinRow = queryOne<{ id: string; bin_number: number; label: string; servo_preset_json: string }>(
      "SELECT id, bin_number, label, servo_preset_json FROM bins WHERE id = ? AND is_active = 1",
      [DISPOSAL_BIN.binId]
    );
    const binId = disposalBinRow?.id || DISPOSAL_BIN.binId;
    const binNumber = disposalBinRow?.bin_number || DISPOSAL_BIN.binNumber;
    const binLabel = DISPOSAL_BIN.displayName;
    const servoPreset = disposalBinRow?.servo_preset_json
      ? JSON.parse(disposalBinRow.servo_preset_json)
      : DISPOSAL_BIN.defaultServoPreset;

    let resolvedOrderId = input.orderId || null;
    let resolvedParcelId = input.parcelId || null;

    if (!resolvedOrderId && resolvedParcelId) {
      const parcelRow = queryOne<{ order_id: string }>("SELECT order_id FROM parcels WHERE id = ?", [resolvedParcelId]);
      resolvedOrderId = parcelRow?.order_id || null;
    }

    const productSummary = resolveProductSummary(resolvedOrderId);

    if (resolvedOrderId) {
      const order = queryOne<{ id: string; status: string; destination_city: string }>(
        "SELECT id, status, destination_city FROM orders WHERE id = ?",
        [resolvedOrderId]
      );
      if (!order) {
        throw new Error(`Order ${resolvedOrderId} not found`);
      }

      // Preserve customer's original destination_city while routing parcel to Bin 4 Disposal
      if (order.status !== 'DISPOSED') {
        transitionOrderStatus(resolvedOrderId, 'DISPOSED', `Disposed (${input.source}): ${input.reason}`, io, true);
      }
      run(
        "UPDATE orders SET assigned_bin_id = ?, assigned_bin = ?, updated_at = ? WHERE id = ?",
        [binId, binLabel, now, resolvedOrderId]
      );

      if (!resolvedParcelId) {
        const existingParcel = queryOne<{ id: string }>("SELECT id FROM parcels WHERE order_id = ?", [resolvedOrderId]);
        resolvedParcelId = existingParcel?.id || null;
      }
      if (resolvedParcelId) {
        run(
          "UPDATE parcels SET status = 'DISPOSED', assigned_bin_id = ?, updated_at = ? WHERE id = ?",
          [binId, now, resolvedParcelId]
        );
      }
    }

    const disposalId = `disp-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    run(
      `INSERT INTO disposal_events (id, order_id, parcel_id, bin_id, source, reason, raw_payload, operator_id, device_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        disposalId,
        resolvedOrderId,
        resolvedParcelId,
        binId,
        input.source,
        input.reason,
        input.rawPayload || null,
        input.operatorId || null,
        input.deviceId || null,
        now
      ]
    );

    // Increment Disposal bin counter exactly once per disposal event
    run("UPDATE bins SET parcel_count = parcel_count + 1, updated_at = ? WHERE id = ?", [now, binId]);

    let commandId: string | undefined;
    if (input.dispatchArm && bridgeOnline) {
      commandId = crypto.randomUUID();
      const payloadJson = JSON.stringify({
        parcelId: resolvedParcelId,
        orderId: resolvedOrderId,
        routeCode: 'DISPOSAL',
        binNumber,
        binLabel,
        isDisposable: true,
        disposalCounted: true,
        servoPreset
      });
      const expiresAt = new Date(Date.now() + cfg.ARM_COMPLETE_TIMEOUT_MS + 30000).toISOString();
      run(
        `INSERT INTO hardware_commands (id, device_id, type, parcel_id, bin_id, payload_json, status, idempotency_key, expires_at, created_at, updated_at)
         VALUES (?, 'arm-esp32', 'SORT_TO_BIN', ?, ?, ?, 'QUEUED', ?, ?, ?, ?)`,
        [commandId, resolvedParcelId, binId, payloadJson, `sort-disp-${disposalId}`, expiresAt, now, now]
      );
      run("UPDATE pipeline_state SET value = 'RUN', updated_at = ? WHERE key = 'conveyor_desired'", [now]);
      run("UPDATE pipeline_state SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = ? WHERE key = 'conveyor_revision'", [now]);
    }

    const alertMessage = resolvedOrderId
      ? `Order ${resolvedOrderId} routed to Disposal (Bin 4): ${input.reason}`
      : `Unlabelled box routed to Disposal (Bin 4): ${input.reason}`;

    createSystemAlert({
      type: 'DISPOSAL_DETECTED',
      severity: 'warning',
      message: alertMessage,
      orderId: resolvedOrderId,
      dedupeKey: resolvedOrderId ? `disposal-${resolvedOrderId}` : null,
      metadata: { source: input.source, reason: input.reason, disposalId },
      io
    });

    recordAudit({
      eventType: resolvedOrderId ? 'ORDER_DISPOSED' : 'DISPOSAL_RECORDED',
      actor: input.actorName || input.operatorId || 'operator',
      source: input.source,
      orderId: resolvedOrderId,
      binCode: 'DISPOSAL',
      details: `${alertMessage}${input.rawPayload ? ` [payload=${input.rawPayload}]` : ''}`
    });

    if (io) {
      io.emit('disposal:recorded', {
        id: disposalId,
        orderId: resolvedOrderId,
        parcelId: resolvedParcelId,
        productSummary,
        bin: { number: binNumber, label: binLabel },
        source: input.source,
        reason: input.reason,
        timestamp: now
      });
      if (input.dispatchArm && bridgeOnline) {
        io.emit('conveyor:desired', { state: 'RUN' });
      }
      io.emit('pipeline:state', getPipelineSnapshot());
    }

    return {
      disposalId,
      orderId: resolvedOrderId || undefined,
      parcelId: resolvedParcelId || undefined,
      productSummary,
      commandId,
      bridgeOnline,
      bin: { number: binNumber, label: binLabel }
    };
  });
}

let recentBadScans: { ts: number }[] = [];

function resolveActiveVerificationOrderRow(explicitOrderId?: string | null) {
  if (explicitOrderId) {
    return queryOne<{ id: string; destination_city: string; status: string; customer_name: string | null }>(
      `SELECT o.id, o.destination_city, o.status, u.name as customer_name
       FROM orders o LEFT JOIN users u ON o.customer_id = u.id
       WHERE o.id = ?`,
      [explicitOrderId]
    );
  }
  const savedId = queryOne<{ value: string }>(
    "SELECT value FROM pipeline_state WHERE key = 'active_verification_order_id'"
  )?.value;
  if (savedId) {
    const saved = queryOne<{ id: string; destination_city: string; status: string; customer_name: string | null }>(
      `SELECT o.id, o.destination_city, o.status, u.name as customer_name
       FROM orders o LEFT JOIN users u ON o.customer_id = u.id
       WHERE o.id = ? AND o.status NOT IN ('CANCELLED', 'DISPOSED')`,
      [savedId]
    );
    if (saved) return saved;
  }
  return queryOne<{ id: string; destination_city: string; status: string; customer_name: string | null }>(
    `SELECT o.id, o.destination_city, o.status, u.name as customer_name
     FROM orders o LEFT JOIN users u ON o.customer_id = u.id
     WHERE o.status IN ('ON_CONVEYOR', 'IR1_DETECTED', 'SCANNING', 'QR_SCANNING', 'PACKED', 'PICKING', 'PACKING', 'CONFIRMED')
     ORDER BY o.updated_at DESC, o.created_at DESC LIMIT 1`
  );
}

function upsertDestinationVerification(params: {
  orderId: string;
  expectedDestination: string;
  expectedCode: string;
  scannedPayload?: string | null;
  scannedDestination?: string | null;
  scannedCode?: string | null;
  status: DestinationVerificationStatus;
  scanSource?: string | null;
  message?: string | null;
  verifiedAt?: string | null;
}) {
  const now = nowSqlUtc();
  run(
    `INSERT INTO destination_verifications
      (order_id, expected_destination, expected_code, scanned_payload, scanned_destination, scanned_code, status, scan_source, message, verified_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(order_id) DO UPDATE SET
       expected_destination = excluded.expected_destination,
       expected_code = excluded.expected_code,
       scanned_payload = excluded.scanned_payload,
       scanned_destination = excluded.scanned_destination,
       scanned_code = excluded.scanned_code,
       status = excluded.status,
       scan_source = excluded.scan_source,
       message = excluded.message,
       verified_at = COALESCE(excluded.verified_at, destination_verifications.verified_at),
       updated_at = excluded.updated_at`,
    [
      params.orderId,
      params.expectedDestination,
      params.expectedCode,
      params.scannedPayload ?? null,
      params.scannedDestination ?? null,
      params.scannedCode ?? null,
      params.status,
      params.scanSource ?? null,
      params.message ?? null,
      params.verifiedAt ?? null,
      now
    ]
  );
}

export function getDestinationVerificationState(requestedOrderId?: string): DestinationVerificationState {
  const rows = query<{ id: string; destination_city: string; status: string; customer_name: string | null; parcel_id: string | null }>(
    `SELECT o.id, o.destination_city, o.status, u.name as customer_name,
            (SELECT p.id FROM parcels p WHERE p.order_id = o.id ORDER BY p.created_at DESC LIMIT 1) as parcel_id
     FROM orders o
     LEFT JOIN users u ON o.customer_id = u.id
     WHERE o.status NOT IN ('CANCELLED', 'DISPOSED', 'DELIVERED')
     ORDER BY o.updated_at DESC, o.created_at DESC
     LIMIT 30`
  );

  const candidateOrders: DestinationVerificationCandidateOrder[] = rows.map(r => {
    const spec = resolveSortableBinForDestination(r.destination_city);
    return {
      id: r.id,
      destination_city: r.destination_city,
      expectedDestination: spec?.code || null,
      expectedCode: spec?.routeCode || null,
      status: r.status,
      customer_name: r.customer_name,
      productSummary: resolveProductSummary(r.id),
      parcel_id: r.parcel_id
    };
  });

  const activeRow = resolveActiveVerificationOrderRow(requestedOrderId);
  let activeOrder: DestinationVerificationCandidateOrder | null = null;
  if (activeRow) {
    const spec = resolveSortableBinForDestination(activeRow.destination_city);
    const parcelRow = queryOne<{ id: string }>("SELECT id FROM parcels WHERE order_id = ? ORDER BY created_at DESC LIMIT 1", [activeRow.id]);
    activeOrder = {
      id: activeRow.id,
      destination_city: activeRow.destination_city,
      expectedDestination: spec?.code || null,
      expectedCode: spec?.routeCode || null,
      status: activeRow.status,
      customer_name: activeRow.customer_name,
      productSummary: resolveProductSummary(activeRow.id),
      parcel_id: parcelRow?.id || null
    };
  }

  const verifRow = activeOrder
    ? queryOne<{
        order_id: string;
        expected_destination: string;
        expected_code: string;
        scanned_payload: string | null;
        scanned_destination: string | null;
        scanned_code: string | null;
        status: DestinationVerificationStatus;
        scan_source: string | null;
        message: string | null;
        verified_at: string | null;
        updated_at: string;
      }>("SELECT * FROM destination_verifications WHERE order_id = ?", [activeOrder.id])
    : null;

  const verifStatus: DestinationVerificationStatus = verifRow?.status || 'NOT_SCANNED';
  const expectedDest = verifRow?.expected_destination || activeOrder?.expectedDestination || null;
  const expectedCode = verifRow?.expected_code || activeOrder?.expectedCode || null;

  const labels: FixedDestinationLabelCard[] = FIXED_DESTINATION_QR_LABELS.map(item => {
    const isExpected = Boolean(expectedDest && expectedDest === item.payload);
    let cardStatus: DestinationVerificationStatus = 'NOT_SCANNED';
    if (activeOrder && verifRow) {
      if (verifStatus === 'VERIFIED' && verifRow.scanned_destination === item.payload) {
        cardStatus = 'VERIFIED';
      } else if (verifStatus === 'DESTINATION_MISMATCH' && (verifRow.scanned_destination === item.payload || isExpected)) {
        cardStatus = 'DESTINATION_MISMATCH';
      } else if ((verifStatus === 'SCANNING' || verifStatus === 'SCAN_ERROR') && isExpected) {
        cardStatus = verifStatus;
      }
    }
    return {
      ...item,
      status: cardStatus,
      isExpectedForActiveOrder: isExpected,
      verifiedAt: cardStatus === 'VERIFIED' ? verifRow?.verified_at || null : null,
      message: cardStatus !== 'NOT_SCANNED' ? verifRow?.message || null : null
    };
  });

  return {
    activeOrder,
    candidateOrders,
    verification: {
      orderId: activeOrder?.id || null,
      expectedDestination: expectedDest,
      expectedCode,
      scannedPayload: verifRow?.scanned_payload || null,
      scannedDestination: verifRow?.scanned_destination || null,
      scannedCode: verifRow?.scanned_code || null,
      status: verifStatus,
      scanSource: verifRow?.scan_source || null,
      message: verifRow?.message || null,
      verifiedAt: verifRow?.verified_at || null,
      updatedAt: verifRow?.updated_at || null
    },
    labels
  };
}

export function setActiveVerificationOrder(orderId: string, io?: SocketIOServer | null): DestinationVerificationState {
  const order = queryOne<{ id: string }>("SELECT id FROM orders WHERE id = ?", [orderId]);
  if (!order) throw new Error(`Order ${orderId} not found`);
  const now = nowSqlUtc();
  run(
    `INSERT INTO pipeline_state (key, value, updated_at) VALUES ('active_verification_order_id', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [orderId, now]
  );
  const state = getDestinationVerificationState(orderId);
  io?.emit('label:verification_updated', state);
  return state;
}

export function setDestinationScanningStatus(
  orderId: string | null | undefined,
  status: 'SCANNING' | 'NOT_SCANNED' | 'SCAN_ERROR',
  message?: string,
  io?: SocketIOServer | null
): DestinationVerificationState {
  const active = resolveActiveVerificationOrderRow(orderId);
  if (active) {
    const spec = resolveSortableBinForDestination(active.destination_city);
    if (spec && !spec.isDisposal) {
      const existing = queryOne<{ status: string }>("SELECT status FROM destination_verifications WHERE order_id = ?", [active.id]);
      if (!(status === 'SCANNING' && existing?.status === 'VERIFIED')) {
        upsertDestinationVerification({
          orderId: active.id,
          expectedDestination: spec.code,
          expectedCode: spec.routeCode,
          status,
          scanSource: 'browser_camera',
          message: message || (status === 'SCANNING' ? 'Camera scanning active' : null)
        });
      }
    }
  }
  const state = getDestinationVerificationState(active?.id);
  io?.emit('label:verification_updated', state);
  return state;
}

export function processScan(req: ScanRequest, io?: SocketIOServer | null): ScanResponse {
  const payload = (req.payload || '').trim().substring(0, 200);
  const now = nowSqlUtc();
  const cfg = getConfig();
  const actorName = req.operatorName || req.operatorId || req.source;

  function writeScanEvent(result: ScanResult, parcelId: string | null, reason?: string) {
    const id = `scan-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    run(
      `INSERT INTO scan_events (id, parcel_id, raw_payload, source, result, reason, operator_id, device_id, decode_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, parcelId, payload, req.source, result, reason || null, req.operatorId || null, req.deviceId || null, req.decodeMs || null, now]
    );
  }

  const verification = verifyLabelPayload(payload);
  const physicalBoxConfirmed = Boolean(req.boxPresent || hasConfirmedBoxAtStation());

  // Helper to route a physically confirmed box to Disposal (Bin 4) WITHOUT inventing fake orders
  const handlePhysicalDisposal = (reasonCode: string, reasonDetail: string, knownOrderId?: string | null, knownParcelId?: string | null): ScanResponse => {
    const productSummary = resolveProductSummary(knownOrderId);
    const disposed = recordDisposalEvent(
      {
        orderId: knownOrderId || null,
        parcelId: knownParcelId || null,
        source: payload ? 'CONVEYOR_INVALID_QR' : 'CONVEYOR_NO_QR',
        reason: reasonDetail,
        rawPayload: payload || null,
        operatorId: req.operatorId || null,
        actorName,
        deviceId: req.deviceId || null,
        dispatchArm: true
      },
      io
    );

    writeScanEvent('DISPOSABLE_FALLBACK', disposed.parcelId || null, `${reasonCode}: ${reasonDetail}`);
    clearScanTimeoutTimer();

    if (io) {
      io.emit('scan:result', {
        result: 'DISPOSABLE_FALLBACK',
        parcelId: disposed.parcelId || null,
        orderId: disposed.orderId || null,
        productSummary,
        bin: disposed.bin,
        source: req.source,
        bridgeOnline: disposed.bridgeOnline,
        timestamp: now
      });
    }

    return {
      result: 'DISPOSABLE_FALLBACK',
      parcelId: disposed.parcelId,
      orderId: disposed.orderId,
      productSummary,
      bin: { number: disposed.bin.number, label: disposed.bin.label, category: 'Disposal', routeCode: 'DISPOSAL' },
      state: knownOrderId ? 'DISPOSED' : 'NO_QR_DISPOSAL',
      dispatchState: disposed.bridgeOnline ? 'COMMAND_QUEUED' : 'DISPOSED',
      bridgeOnline: disposed.bridgeOnline,
      commandId: disposed.commandId,
      message: `${reasonDetail} — routed to Disposal (Bin 4)`
    };
  };

  // Empty scan string guard: never log Disposal for empty camera frame!
  if (!payload) {
    if (req.boxPresent) {
      return handlePhysicalDisposal('NO_QR', 'Confirmed box at station with no readable QR');
    }
    return {
      result: 'INVALID_FORMAT',
      dispatchState: 'REJECTED',
      message: 'No QR payload provided'
    };
  }

  // 2. Invalid Format
  if (!verification.valid && verification.reason === 'INVALID_FORMAT') {
    if (req.boxPresent) {
      return handlePhysicalDisposal('INVALID_FORMAT', 'Invalid or unrecognized QR on box');
    }
    writeScanEvent('INVALID_FORMAT', null, 'Payload format invalid');
    recordAudit({
      eventType: 'SCAN_REJECTED',
      actor: actorName,
      source: req.source,
      details: `Rejected invalid QR format: ${payload}`
    });
    const activeOrder = resolveActiveVerificationOrderRow(req.orderId);
    const activeSpec = activeOrder ? resolveSortableBinForDestination(activeOrder.destination_city) : null;
    if (activeOrder && activeSpec && !activeSpec.isDisposal) {
      upsertDestinationVerification({
        orderId: activeOrder.id,
        expectedDestination: activeSpec.code,
        expectedCode: activeSpec.routeCode,
        scannedPayload: payload,
        status: 'SCAN_ERROR',
        scanSource: req.source,
        message: 'Unrecognized QR payload format'
      });
      io?.emit('label:verification_updated', getDestinationVerificationState(activeOrder.id));
    }
    return { result: 'INVALID_FORMAT', verificationStatus: 'SCAN_ERROR', dispatchState: 'REJECTED', message: 'Invalid label format' };
  }

  // 3. Disposal QR Explicitly Forbidden
  if (!verification.valid && verification.reason === 'DISPOSAL_FORBIDDEN') {
    writeScanEvent('REJECTED', verification.parcelId || null, 'QR codes cannot encode Disposal destination');
    recordAudit({
      eventType: 'SCAN_REJECTED',
      actor: actorName,
      source: req.source,
      details: `Blocked QR encoding Disposal route: ${payload}`
    });
    if (physicalBoxConfirmed) {
      return handlePhysicalDisposal('DISPOSAL_QR_BLOCKED', 'Disposal QR is not permitted; physical box diverted to Disposal', verification.orderId, verification.parcelId);
    }
    return { result: 'REJECTED', verificationStatus: 'SCAN_ERROR', dispatchState: 'REJECTED', message: 'QR codes are not valid for Disposal' };
  }

  // 4. Bad Checksum (Signature Failure)
  if (!verification.valid && verification.reason === 'BAD_CHECKSUM') {
    const nowMs = Date.now();
    recentBadScans = recentBadScans.filter(s => nowMs - s.ts < 30000);
    recentBadScans.push({ ts: nowMs });

    if (recentBadScans.length >= 3) {
      const faultId = `fault-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      run(
        "INSERT INTO pipeline_faults (id, type, detail, created_at) VALUES (?, 'BAD_SCAN', ?, ?)",
        [faultId, '3+ consecutive bad checksums in 30s', now]
      );
      if (io) io.emit('fault:created', { id: faultId, type: 'BAD_SCAN', detail: '3+ consecutive bad checksums', created_at: now });
      recentBadScans = [];
    }

    writeScanEvent('BAD_CHECKSUM', verification.parcelId || null, 'HMAC verification failed');
    recordAudit({
      eventType: 'SCAN_REJECTED',
      actor: actorName,
      source: req.source,
      details: `Bad QR checksum: ${payload}`
    });
    if (req.boxPresent) {
      return handlePhysicalDisposal('BAD_CHECKSUM', 'Tampered or unreadable QR checksum on physical box', verification.orderId, verification.parcelId);
    }
    return { result: 'BAD_CHECKSUM', parcelId: verification.parcelId, dispatchState: 'REJECTED', message: 'Label checksum invalid — verification failed' };
  }

  // 4b. Fixed Destination QR Label Verification (PUNE -> PN, MAHARASHTRA -> MH, DELHI -> DEL)
  if (verification.type === 'FIXED_DESTINATION') {
    const scannedSpec = normalizeFixedDestinationPayload(payload);
    if (!scannedSpec) {
      return { result: 'INVALID_FORMAT', verificationStatus: 'SCAN_ERROR', dispatchState: 'REJECTED', message: 'Unsupported fixed destination QR payload' };
    }

    const activeOrder = resolveActiveVerificationOrderRow(req.orderId);
    if (!activeOrder) {
      writeScanEvent('WRONG_STATE', null, `No active order selected for destination QR ${scannedSpec.payload}`);
      recordAudit({
        eventType: 'SCAN_REJECTED',
        actor: actorName,
        source: req.source,
        binCode: scannedSpec.payload,
        details: `Scanned ${scannedSpec.payload} (${scannedSpec.code}) with no active parcel/order selected`
      });
      io?.emit('label:verification_updated', getDestinationVerificationState());
      return {
        result: 'WRONG_STATE',
        verificationStatus: 'SCAN_ERROR',
        scannedDestination: scannedSpec.payload,
        scannedCode: scannedSpec.code,
        dispatchState: 'REJECTED',
        message: 'Select an active order/parcel before scanning a destination QR label'
      };
    }

    const productSummary = resolveProductSummary(activeOrder.id);
    if (activeOrder.status === 'DISPOSED' || activeOrder.status === 'CANCELLED') {
      writeScanEvent('REJECTED', null, `Order ${activeOrder.id} is ${activeOrder.status}`);
      return {
        result: 'REJECTED',
        verificationStatus: 'SCAN_ERROR',
        orderId: activeOrder.id,
        productSummary,
        dispatchState: 'REJECTED',
        message: `Order ${activeOrder.id} is ${activeOrder.status} and cannot be verified`
      };
    }

    const expectedRouting = resolveRoutingBin(activeOrder.id);
    const expectedSpec = resolveSortableBinForDestination(activeOrder.destination_city);
    if (!expectedRouting || !expectedSpec || expectedSpec.isDisposal) {
      writeScanEvent('REJECTED', null, `Order ${activeOrder.id} destination "${activeOrder.destination_city}" is not sortable`);
      if (physicalBoxConfirmed) {
        return handlePhysicalDisposal('INVALID_ORDER_DESTINATION', `Order ${activeOrder.id} destination "${activeOrder.destination_city}" outside canonical hubs`, activeOrder.id, null);
      }
      return {
        result: 'REJECTED',
        verificationStatus: 'SCAN_ERROR',
        orderId: activeOrder.id,
        productSummary,
        dispatchState: 'REJECTED',
        message: `Order destination "${activeOrder.destination_city}" cannot be routed`
      };
    }

    // Mismatch check against active order's expected destination
    if (scannedSpec.payload !== expectedRouting.routeCode) {
      const mismatchMsg = `Destination mismatch for ${activeOrder.id}: expected ${expectedSpec.displayName.toUpperCase()} (${expectedSpec.routeCode}), scanned ${scannedSpec.payload} (${scannedSpec.code})`;
      upsertDestinationVerification({
        orderId: activeOrder.id,
        expectedDestination: expectedSpec.code,
        expectedCode: expectedSpec.routeCode,
        scannedPayload: payload,
        scannedDestination: scannedSpec.payload,
        scannedCode: scannedSpec.code,
        status: 'DESTINATION_MISMATCH',
        scanSource: req.source,
        message: mismatchMsg
      });
      writeScanEvent('REJECTED', null, mismatchMsg);
      recordAudit({
        eventType: 'SCAN_REJECTED',
        actor: actorName,
        source: req.source,
        orderId: activeOrder.id,
        binCode: scannedSpec.payload,
        details: mismatchMsg
      });
      const verifState = getDestinationVerificationState(activeOrder.id);
      if (io) {
        io.emit('label:verification_updated', verifState);
        io.emit('scan:result', {
          result: 'REJECTED',
          verificationStatus: 'DESTINATION_MISMATCH',
          orderId: activeOrder.id,
          expectedDestination: expectedSpec.code,
          expectedCode: expectedSpec.routeCode,
          scannedDestination: scannedSpec.payload,
          scannedCode: scannedSpec.code,
          productSummary,
          source: req.source,
          timestamp: now,
          message: mismatchMsg
        });
        io.emit('pipeline:state', getPipelineSnapshot());
      }
      return {
        result: 'REJECTED',
        verificationStatus: 'DESTINATION_MISMATCH',
        orderId: activeOrder.id,
        productSummary,
        expectedDestination: expectedSpec.code,
        expectedCode: expectedSpec.routeCode,
        scannedDestination: scannedSpec.payload,
        scannedCode: scannedSpec.code,
        dispatchState: 'REJECTED',
        message: mismatchMsg
      };
    }

    // Duplicate check per active order
    const existingVerif = queryOne<{ status: string }>("SELECT status FROM destination_verifications WHERE order_id = ?", [activeOrder.id]);
    const existingParcel = queryOne<{ id: string; status: string }>("SELECT id, status FROM parcels WHERE order_id = ? ORDER BY created_at DESC LIMIT 1", [activeOrder.id]);
    const prevAccepted = existingParcel
      ? queryOne<{ id: string }>("SELECT id FROM scan_events WHERE parcel_id = ? AND result = 'ACCEPTED'", [existingParcel.id])
      : null;

    if (existingVerif?.status === 'VERIFIED' || prevAccepted) {
      writeScanEvent('DUPLICATE', existingParcel?.id || null, `Destination already verified for ${activeOrder.id}`);
      return {
        result: 'DUPLICATE',
        verificationStatus: 'VERIFIED',
        parcelId: existingParcel?.id,
        orderId: activeOrder.id,
        productSummary,
        expectedDestination: expectedSpec.code,
        expectedCode: expectedSpec.routeCode,
        scannedDestination: scannedSpec.payload,
        scannedCode: scannedSpec.code,
        state: existingParcel?.status || activeOrder.status,
        dispatchState: 'REJECTED',
        message: `Order ${activeOrder.id} (${scannedSpec.payload}) already verified — duplicate scan ignored`
      };
    }

    const targetBin = queryOne<{ id: string; bin_number: number; label: string; servo_preset_json: string }>(
      "SELECT id, bin_number, label, servo_preset_json FROM bins WHERE id = ? AND is_active = 1 AND is_disposable_fallback = 0",
      [expectedRouting.binId]
    );
    if (!targetBin) {
      return {
        result: 'REJECTED',
        verificationStatus: 'SCAN_ERROR',
        orderId: activeOrder.id,
        dispatchState: 'REJECTED',
        message: `Bin for ${expectedRouting.binLabel} is disabled`
      };
    }

    const bridgeOnline = cfg.HARDWARE_MODE === 'simulator' || isArmBridgeOnline();

    return transaction(() => {
      let parcelId = existingParcel?.id;
      if (!parcelId) {
        try {
          const created = createOrGetLabel(activeOrder.id);
          parcelId = created.parcel.id;
        } catch {
          parcelId = `PF-VER-${Date.now().toString().slice(-6)}`;
          run(
            `INSERT INTO parcels (id, order_id, label_version, label_payload, status, assigned_bin_id, created_at, updated_at)
             VALUES (?, ?, 1, ?, 'SCANNED', ?, ?, ?)`,
            [parcelId, activeOrder.id, `PF1.${parcelId}.${activeOrder.id}.${scannedSpec.payload}.FIXED`, targetBin.id, now, now]
          );
        }
      }

      run("UPDATE orders SET assigned_bin_id = ?, assigned_bin = ? WHERE id = ?", [targetBin.id, expectedRouting.binLabel, activeOrder.id]);
      run("UPDATE parcels SET status = 'SCANNED', assigned_bin_id = ?, scanned_at = ?, updated_at = ? WHERE id = ?", [targetBin.id, now, now, parcelId]);
      transitionOrderStatus(activeOrder.id, 'SCANNED', `Fixed destination QR verified: ${scannedSpec.payload} (${scannedSpec.code})`, io, true);

      let commandId: string | undefined;
      if (bridgeOnline) {
        commandId = crypto.randomUUID();
        const payloadJson = JSON.stringify({
          parcelId,
          orderId: activeOrder.id,
          routeCode: scannedSpec.payload,
          binNumber: targetBin.bin_number,
          binLabel: expectedRouting.binLabel,
          servoPreset: JSON.parse(targetBin.servo_preset_json || '{}')
        });
        const expiresAt = new Date(Date.now() + cfg.ARM_COMPLETE_TIMEOUT_MS + 30000).toISOString();

        run(
          `INSERT INTO hardware_commands (id, device_id, type, parcel_id, bin_id, payload_json, status, idempotency_key, expires_at, created_at, updated_at)
           VALUES (?, 'arm-esp32', 'SORT_TO_BIN', ?, ?, ?, 'QUEUED', ?, ?, ?, ?)`,
          [commandId, parcelId, targetBin.id, payloadJson, `sort-${parcelId}-${Date.now()}`, expiresAt, now, now]
        );
        run("UPDATE pipeline_state SET value = 'RUN', updated_at = ? WHERE key = 'conveyor_desired'", [now]);
        run("UPDATE pipeline_state SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = ? WHERE key = 'conveyor_revision'", [now]);
      } else {
        createSystemAlert({
          type: 'HARDWARE_ERROR',
          severity: 'warning',
          message: `Order ${activeOrder.id} verified for ${expectedRouting.binLabel}, but ESP32 sorter bridge is offline`,
          orderId: activeOrder.id,
          dedupeKey: 'arm-bridge-offline',
          io
        });
      }

      const verifiedMsg = `Verified ${scannedSpec.payload} (${scannedSpec.code}) for ${activeOrder.id} -> Bin ${targetBin.bin_number}`;
      upsertDestinationVerification({
        orderId: activeOrder.id,
        expectedDestination: expectedSpec.code,
        expectedCode: expectedSpec.routeCode,
        scannedPayload: payload,
        scannedDestination: scannedSpec.payload,
        scannedCode: scannedSpec.code,
        status: 'VERIFIED',
        scanSource: req.source,
        message: verifiedMsg,
        verifiedAt: now
      });

      writeScanEvent('ACCEPTED', parcelId, verifiedMsg);
      recordAudit({
        eventType: 'SCAN_ACCEPTED',
        actor: actorName,
        source: req.source,
        orderId: activeOrder.id,
        binCode: scannedSpec.payload,
        details: verifiedMsg
      });
      clearScanTimeoutTimer();
      recentBadScans = [];

      const verifState = getDestinationVerificationState(activeOrder.id);
      if (io) {
        io.emit('label:verification_updated', verifState);
        io.emit('scan:result', {
          result: 'ACCEPTED',
          verificationStatus: 'VERIFIED',
          parcelId,
          orderId: activeOrder.id,
          productSummary,
          expectedDestination: expectedSpec.code,
          expectedCode: expectedSpec.routeCode,
          scannedDestination: scannedSpec.payload,
          scannedCode: scannedSpec.code,
          bin: { number: targetBin.bin_number, label: expectedRouting.binLabel, routeCode: scannedSpec.payload },
          source: req.source,
          bridgeOnline,
          timestamp: now
        });
        if (bridgeOnline) io.emit('conveyor:desired', { state: 'RUN' });
        io.emit('pipeline:state', getPipelineSnapshot());
      }

      return {
        result: 'ACCEPTED' as ScanResult,
        verificationStatus: 'VERIFIED',
        parcelId,
        orderId: activeOrder.id,
        productSummary,
        expectedDestination: expectedSpec.code,
        expectedCode: expectedSpec.routeCode,
        scannedDestination: scannedSpec.payload,
        scannedCode: scannedSpec.code,
        bin: { number: targetBin.bin_number, label: expectedRouting.binLabel, category: expectedRouting.categoryName, routeCode: scannedSpec.payload },
        state: 'SCANNED',
        dispatchState: bridgeOnline ? 'COMMAND_QUEUED' : 'ROUTE_REQUESTED_HARDWARE_OFFLINE',
        bridgeOnline,
        commandId,
        message: verifiedMsg
      };
    });
  }

  // 5. ROUTE Profile Card Scanned (e.g. PF1.ROUTE.MAHARASHTRA.<mac>)
  if (verification.type === 'ROUTE') {
    const routeCode = verification.routeCode!;
    const canonicalBin = getCanonicalBinByCode(routeCode);
    if (!canonicalBin || canonicalBin.isDisposal) {
      return handlePhysicalDisposal('UNKNOWN_ROUTE', `Unsupported route code ${routeCode}`);
    }

    const targetBin = queryOne<{ id: string; bin_number: number; label: string; servo_preset_json: string }>(
      "SELECT id, bin_number, label, servo_preset_json FROM bins WHERE id = ? AND is_active = 1 AND is_disposable_fallback = 0",
      [canonicalBin.binId]
    );
    if (!targetBin) {
      return { result: 'REJECTED', dispatchState: 'REJECTED', message: `Bin for ${canonicalBin.displayName} is disabled` };
    }

    const bridgeOnline = cfg.HARDWARE_MODE === 'simulator' || isArmBridgeOnline();

    return transaction(() => {
      const activeOrder = queryOne<{ id: string; status: string; destination_city: string }>(
        "SELECT id, status, destination_city FROM orders WHERE status IN ('ON_CONVEYOR', 'CONVEYOR_READY', 'IR1_DETECTED', 'SCANNING', 'QR_SCANNING', 'PACKED') ORDER BY updated_at DESC LIMIT 1"
      );

      let parcelId = `PF-ROUTE-${canonicalBin.code}-${Date.now().toString().slice(-6)}`;
      let orderId: string | undefined;

      if (activeOrder) {
        const orderRouting = resolveRoutingBin(activeOrder.id);
        if (orderRouting && orderRouting.binId === targetBin.id) {
          orderId = activeOrder.id;
          const existingParcel = queryOne<{ id: string }>("SELECT id FROM parcels WHERE order_id = ?", [orderId]);
          if (existingParcel) {
            parcelId = existingParcel.id;
          } else {
            parcelId = `PF-ROUTE-${canonicalBin.code}-${Date.now().toString().slice(-6)}`;
            run(
              `INSERT INTO parcels (id, order_id, label_version, label_payload, status, assigned_bin_id, created_at, updated_at)
               VALUES (?, ?, 1, ?, 'SCANNED', ?, ?, ?)`,
              [parcelId, orderId, payload, targetBin.id, now, now]
            );
          }

          run("UPDATE orders SET assigned_bin_id = ?, assigned_bin = ? WHERE id = ?", [targetBin.id, canonicalBin.displayName, orderId]);
          run("UPDATE parcels SET status = 'SCANNED', assigned_bin_id = ?, scanned_at = ?, updated_at = ? WHERE id = ?", [targetBin.id, now, now, parcelId]);

          transitionOrderStatus(orderId, 'ROUTE_IDENTIFIED', `Identified Route Profile: ${canonicalBin.displayName} (${canonicalBin.code})`, io, true);
          transitionOrderStatus(orderId, 'SCANNED', `QR scanned (${req.source})`, io, true);
        }
      }

      let commandId: string | undefined;
      if (bridgeOnline) {
        commandId = crypto.randomUUID();
        const payloadJson = JSON.stringify({
          parcelId,
          orderId: orderId || null,
          routeCode: canonicalBin.code,
          binNumber: targetBin.bin_number,
          binLabel: canonicalBin.displayName,
          servoPreset: JSON.parse(targetBin.servo_preset_json || '{}')
        });
        const expiresAt = new Date(Date.now() + cfg.ARM_COMPLETE_TIMEOUT_MS + 30000).toISOString();

        run(
          `INSERT INTO hardware_commands (id, device_id, type, parcel_id, bin_id, payload_json, status, idempotency_key, expires_at, created_at, updated_at)
           VALUES (?, 'arm-esp32', 'SORT_TO_BIN', ?, ?, ?, 'QUEUED', ?, ?, ?, ?)`,
          [commandId, parcelId, targetBin.id, payloadJson, `sort-${parcelId}-${Date.now()}`, expiresAt, now, now]
        );
        run("UPDATE pipeline_state SET value = 'RUN', updated_at = ? WHERE key = 'conveyor_desired'", [now]);
        run("UPDATE pipeline_state SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = ? WHERE key = 'conveyor_revision'", [now]);
      } else {
        createSystemAlert({
          type: 'HARDWARE_ERROR',
          severity: 'warning',
          message: `Route ${canonicalBin.displayName} scanned while hardware bridge is offline — command not dispatched`,
          dedupeKey: 'arm-bridge-offline',
          io
        });
      }

      writeScanEvent('ACCEPTED', parcelId, `Route card: ${canonicalBin.displayName}`);
      recordAudit({
        eventType: 'SCAN_ACCEPTED',
        actor: actorName,
        source: req.source,
        orderId: orderId || null,
        binCode: canonicalBin.code,
        details: `Accepted route profile ${canonicalBin.displayName} (Bin ${targetBin.bin_number})${bridgeOnline ? '' : ' [bridge offline]'}`
      });
      clearScanTimeoutTimer();
      recentBadScans = [];

      if (io) {
        io.emit('scan:result', {
          result: 'ACCEPTED',
          parcelId,
          orderId,
          bin: { number: targetBin.bin_number, label: canonicalBin.displayName, routeCode: canonicalBin.code },
          source: req.source,
          bridgeOnline,
          timestamp: now
        });
        if (bridgeOnline) io.emit('conveyor:desired', { state: 'RUN' });
      }

      return {
        result: 'ACCEPTED' as ScanResult,
        parcelId,
        orderId,
        bin: { number: targetBin.bin_number, label: canonicalBin.displayName, routeCode: canonicalBin.code },
        state: 'SCANNED',
        dispatchState: bridgeOnline ? 'COMMAND_QUEUED' : 'ROUTE_REQUESTED_HARDWARE_OFFLINE',
        bridgeOnline,
        commandId,
        message: bridgeOnline
          ? `Route ${canonicalBin.displayName} (Bin ${targetBin.bin_number}) accepted — hardware command queued`
          : `Route ${canonicalBin.displayName} accepted — ESP32 hardware bridge offline`
      };
    });
  }

  // 6. Standard Parcel QR Scan (verifies stored parcel + stored order + destination match)
  const parcelId = verification.parcelId!;
  const parcel = queryOne<{
    id: string; order_id: string; status: string; assigned_bin_id: string | null;
  }>("SELECT id, order_id, status, assigned_bin_id FROM parcels WHERE id = ?", [parcelId]);

  if (!parcel) {
    writeScanEvent('UNKNOWN_PARCEL', parcelId, 'No parcel found with this ID');
    recordAudit({
      eventType: 'SCAN_REJECTED',
      actor: actorName,
      source: req.source,
      details: `Unknown parcel ID scanned: ${parcelId}`
    });
    if (req.boxPresent) {
      return handlePhysicalDisposal('UNKNOWN_PARCEL', `Unknown parcel ${parcelId} on physical box`, null, null);
    }
    return { result: 'UNKNOWN_PARCEL', parcelId, dispatchState: 'REJECTED', message: 'Unknown parcel — not registered in ParcelFlow' };
  }

  // Order check BEFORE duplicate or sorting
  const order = queryOne<{ status: string; destination_city: string }>(
    "SELECT status, destination_city FROM orders WHERE id = ?",
    [parcel.order_id]
  );
  const resolvedProductSummary = resolveProductSummary(parcel.order_id);
  if (!order) {
    writeScanEvent('WRONG_STATE', parcelId, 'Order not found');
    return { result: 'WRONG_STATE', parcelId, orderId: parcel.order_id, productSummary: resolvedProductSummary, dispatchState: 'REJECTED', message: 'Order not found' };
  }
  if (order.status === 'DISPOSED' || order.status === 'CANCELLED') {
    writeScanEvent('REJECTED', parcelId, `Order is ${order.status}`);
    recordAudit({
      eventType: 'SCAN_REJECTED',
      actor: actorName,
      source: req.source,
      orderId: parcel.order_id,
      details: `Rejected scan for ${order.status} order ${parcel.order_id}`
    });
    return {
      result: 'REJECTED',
      parcelId,
      orderId: parcel.order_id,
      productSummary: resolvedProductSummary,
      state: order.status,
      dispatchState: 'REJECTED',
      message: `Order ${parcel.order_id} is ${order.status} and cannot be sorted`
    };
  }

  // Duplicate check
  const prevAccepted = queryOne<{ id: string }>(
    "SELECT id FROM scan_events WHERE parcel_id = ? AND result = 'ACCEPTED'",
    [parcelId]
  );
  if (prevAccepted) {
    writeScanEvent('DUPLICATE', parcelId, 'Already scanned and accepted');
    return {
      result: 'DUPLICATE',
      parcelId,
      orderId: parcel.order_id,
      productSummary: resolvedProductSummary,
      state: parcel.status,
      dispatchState: 'REJECTED',
      message: 'Parcel already scanned — no state change'
    };
  }

  // Pipeline gate (single parcel mode)
  if (isSingleParcelMode()) {
    const inFlight = queryOne<{ id: string }>(
      "SELECT id FROM parcels WHERE status IN ('SCANNED', 'AT_PICK_POINT', 'SORTING') AND id != ? LIMIT 1",
      [parcelId]
    );
    if (inFlight) {
      writeScanEvent('BUSY', parcelId, `Pipeline busy — ${inFlight.id} in flight`);
      return {
        result: 'BUSY',
        parcelId,
        orderId: parcel.order_id,
        productSummary: resolvedProductSummary,
        dispatchState: 'REJECTED',
        message: 'Pipeline busy — wait for current parcel to finish sorting'
      };
    }
  }

  // State validation
  const validStates = ['ON_CONVEYOR', 'CONVEYOR_READY', 'IR1_DETECTED', 'SCANNING', 'QR_SCANNING', 'PACKED'];
  if (!validStates.includes(order.status)) {
    writeScanEvent('WRONG_STATE', parcelId, `Order status ${order.status} not eligible for sorting`);
    return {
      result: 'WRONG_STATE',
      parcelId,
      orderId: parcel.order_id,
      productSummary: resolvedProductSummary,
      state: order.status,
      dispatchState: 'REJECTED',
      message: `Order is ${order.status} — must be PACKED or ON_CONVEYOR`
    };
  }

  // Resolve target bin STRICTLY from stored order destination and verify QR claims match
  const routing = resolveRoutingBin(parcel.order_id);
  if (!routing) {
    writeScanEvent('REJECTED', parcelId, `Invalid stored order destination "${order.destination_city}"`);
    if (physicalBoxConfirmed) {
      return handlePhysicalDisposal('INVALID_ORDER_DESTINATION', `Order ${parcel.order_id} has non-canonical destination "${order.destination_city}"`, parcel.order_id, parcelId);
    }
    return {
      result: 'REJECTED',
      parcelId,
      orderId: parcel.order_id,
      dispatchState: 'REJECTED',
      message: `Order destination "${order.destination_city}" cannot be routed`
    };
  }

  if (verification.orderId && verification.orderId !== parcel.order_id) {
    writeScanEvent('REJECTED', parcelId, `QR order ID mismatch (${verification.orderId} !== ${parcel.order_id})`);
    recordAudit({
      eventType: 'SCAN_REJECTED',
      actor: actorName,
      source: req.source,
      orderId: parcel.order_id,
      details: `QR order ID mismatch: scanned ${verification.orderId}, expected ${parcel.order_id}`
    });
    return {
      result: 'REJECTED',
      parcelId,
      orderId: parcel.order_id,
      dispatchState: 'REJECTED',
      message: 'QR order identifier mismatch'
    };
  }

  if (verification.routeCode && verification.routeCode !== routing.routeCode) {
    writeScanEvent('REJECTED', parcelId, `QR route mismatch (${verification.routeCode} !== ${routing.routeCode})`);
    recordAudit({
      eventType: 'SCAN_REJECTED',
      actor: actorName,
      source: req.source,
      orderId: parcel.order_id,
      details: `QR destination mismatch: label says ${verification.routeCode}, stored order is ${routing.routeCode}`
    });
    return {
      result: 'REJECTED',
      parcelId,
      orderId: parcel.order_id,
      dispatchState: 'REJECTED',
      message: `QR destination (${verification.routeCode}) does not match stored order destination (${routing.binLabel})`
    };
  }

  const bridgeOnline = cfg.HARDWARE_MODE === 'simulator' || isArmBridgeOnline();
  const productSummary = resolveProductSummary(parcel.order_id);

  return transaction(() => {
    run("UPDATE parcels SET assigned_bin_id = ? WHERE id = ?", [routing.binId, parcelId]);
    run("UPDATE orders SET assigned_bin_id = ?, assigned_bin = ? WHERE id = ?", [routing.binId, routing.binLabel, parcel.order_id]);

    if (order.status === 'PACKED') {
      transitionOrderStatus(parcel.order_id, 'ON_CONVEYOR', 'Moved to conveyor scan station', io, true);
    }

    transitionOrderStatus(parcel.order_id, 'ROUTE_IDENTIFIED', `Destination: ${routing.binLabel} (Bin ${routing.binNumber})`, io, true);
    transitionOrderStatus(parcel.order_id, 'SCANNED', `QR scanned (${req.source})`, io, true);

    run("UPDATE parcels SET status = 'SCANNED', scanned_at = ?, updated_at = ? WHERE id = ?", [now, now, parcelId]);

    let commandId: string | undefined;
    if (bridgeOnline) {
      commandId = crypto.randomUUID();
      const binData = queryOne<{ servo_preset_json: string }>("SELECT servo_preset_json FROM bins WHERE id = ?", [routing.binId]);
      const payloadJson = JSON.stringify({
        parcelId,
        orderId: parcel.order_id,
        routeCode: routing.routeCode,
        binNumber: routing.binNumber,
        binLabel: routing.binLabel,
        servoPreset: binData ? JSON.parse(binData.servo_preset_json) : {}
      });
      const expiresAt = new Date(Date.now() + cfg.ARM_COMPLETE_TIMEOUT_MS + 30000).toISOString();

      run(
        `INSERT INTO hardware_commands (id, device_id, type, parcel_id, bin_id, payload_json, status, idempotency_key, expires_at, created_at, updated_at)
         VALUES (?, 'arm-esp32', 'SORT_TO_BIN', ?, ?, ?, 'QUEUED', ?, ?, ?, ?)`,
        [commandId, parcelId, routing.binId, payloadJson, `sort-${parcelId}`, expiresAt, now, now]
      );

      run("UPDATE pipeline_state SET value = 'RUN', updated_at = ? WHERE key = 'conveyor_desired'", [now]);
      run("UPDATE pipeline_state SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = ? WHERE key = 'conveyor_revision'", [now]);
    } else {
      createSystemAlert({
        type: 'HARDWARE_ERROR',
        severity: 'warning',
        message: `Order ${parcel.order_id} scanned for ${routing.binLabel}, but ESP32 sorter bridge is offline`,
        orderId: parcel.order_id,
        dedupeKey: 'arm-bridge-offline',
        io
      });
    }

    writeScanEvent('ACCEPTED', parcelId, `Verified -> ${routing.binLabel} (Bin ${routing.binNumber})`);
    recordAudit({
      eventType: 'SCAN_ACCEPTED',
      actor: actorName,
      source: req.source,
      orderId: parcel.order_id,
      binCode: routing.routeCode,
      details: `QR verified for ${parcel.order_id} -> ${routing.binLabel} (Bin ${routing.binNumber})${bridgeOnline ? '' : ' [bridge offline]'}`
    });
    clearScanTimeoutTimer();
    recentBadScans = [];

    if (io) {
      io.emit('scan:result', {
        result: 'ACCEPTED',
        parcelId,
        orderId: parcel.order_id,
        productSummary,
        bin: { number: routing.binNumber, label: routing.binLabel, routeCode: routing.routeCode },
        source: req.source,
        bridgeOnline,
        timestamp: now
      });
      if (bridgeOnline) io.emit('conveyor:desired', { state: 'RUN' });
      io.emit('pipeline:state', getPipelineSnapshot());
    }

    return {
      result: 'ACCEPTED' as ScanResult,
      parcelId,
      orderId: parcel.order_id,
      productSummary,
      bin: { number: routing.binNumber, label: routing.binLabel, category: routing.categoryName, routeCode: routing.routeCode },
      state: 'SCANNED',
      dispatchState: bridgeOnline ? 'COMMAND_QUEUED' : 'ROUTE_REQUESTED_HARDWARE_OFFLINE',
      bridgeOnline,
      commandId,
      message: bridgeOnline
        ? `Parcel verified — routing to ${routing.binLabel} (Bin ${routing.binNumber})`
        : `Parcel verified for ${routing.binLabel} — ESP32 bridge offline; awaiting hardware connection`
    };
  });
}
