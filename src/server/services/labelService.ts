import crypto from 'crypto';
import { queryOne, run, transaction } from '../db';
import { getConfig } from '../config';
import { getCanonicalBinByCode, normalizeFixedDestinationPayload, resolveSortableBinForDestination } from '../../shared/bins';

// ────────────────────────────────────────────────────────────
// Parcel ID generation: PF-YYMMDD-NNNN (NNNN resets daily)
// ────────────────────────────────────────────────────────────
function generateParcelId(): string {
  const now = new Date();
  const yy = String(now.getFullYear()).slice(2);
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const datePrefix = `PF-${yy}${mm}${dd}`;

  // Count existing parcels with today's prefix (plus uniqueness guard)
  const count = queryOne<{ cnt: number }>(
    "SELECT COUNT(*) as cnt FROM parcels WHERE id LIKE ?",
    [`${datePrefix}-%`]
  );
  let seq = (count?.cnt || 0) + 1;
  let candidate = `${datePrefix}-${String(seq).padStart(4, '0')}`;
  while (queryOne<{ id: string }>("SELECT id FROM parcels WHERE id = ?", [candidate])) {
    seq += 1;
    candidate = `${datePrefix}-${String(seq).padStart(4, '0')}`;
  }
  return candidate;
}

// ────────────────────────────────────────────────────────────
// Label payload:
//   PF1.<parcelId>.<orderId>.<MAHARASHTRA|PUNE|DELHI>.<mac10>
//   (also verifies PF1.<parcelId>.<routeCode>.<mac10>, PF1.<parcelId>.<mac10>,
//    and PF1.ROUTE.<routeCode>.<mac10>)
// ────────────────────────────────────────────────────────────
export function computeMac(data: string): string {
  const secret = getConfig().LABEL_SECRET;
  return crypto.createHmac('sha256', secret).update(data).digest('hex').substring(0, 10);
}

export function generateRouteQrPayload(routeCode: string): string {
  const canonical = getCanonicalBinByCode(routeCode);
  if (!canonical || canonical.isDisposal) {
    throw new Error(`Cannot generate QR route payload for Disposal or unsupported destination: ${routeCode}`);
  }
  const prefix = `PF1.ROUTE.${canonical.code}`;
  const mac = computeMac(prefix);
  return `${prefix}.${mac}`;
}

export function generateLabelPayload(parcelId: string, routeCode?: string, orderId?: string): string {
  if (routeCode) {
    const canonical = getCanonicalBinByCode(routeCode);
    if (!canonical || canonical.isDisposal) {
      throw new Error(`QR labels cannot be generated for Disposal or unsupported destination: ${routeCode}`);
    }
    if (orderId) {
      const prefix = `PF1.${parcelId}.${orderId}.${canonical.code}`;
      return `${prefix}.${computeMac(prefix)}`;
    }
    const prefix = `PF1.${parcelId}.${canonical.code}`;
    return `${prefix}.${computeMac(prefix)}`;
  }
  const prefix = `PF1.${parcelId}`;
  return `${prefix}.${computeMac(prefix)}`;
}

export interface LabelVerificationResult {
  valid: boolean;
  type?: 'PARCEL' | 'ROUTE' | 'FIXED_DESTINATION';
  parcelId?: string;
  orderId?: string;
  routeCode?: string;
  destinationCode?: 'PN' | 'MH' | 'DEL';
  reason?: 'INVALID_FORMAT' | 'BAD_CHECKSUM' | 'DISPOSAL_FORBIDDEN';
  isFallback?: boolean;
}

export function verifyLabelPayload(payload: string): LabelVerificationResult {
  if (!payload || typeof payload !== 'string') {
    return { valid: false, reason: 'INVALID_FORMAT', isFallback: true };
  }

  const trimmed = payload.trim();
  const upper = trimmed.toUpperCase();
  if (upper === 'DISPOSAL') {
    return { valid: false, routeCode: 'DISPOSAL', reason: 'DISPOSAL_FORBIDDEN', isFallback: true };
  }

  const fixedSpec = normalizeFixedDestinationPayload(trimmed);
  if (fixedSpec) {
    return {
      valid: true,
      type: 'FIXED_DESTINATION',
      routeCode: fixedSpec.payload,
      destinationCode: fixedSpec.code
    };
  }

  const parts = trimmed.split('.');
  if (parts.length < 3 || parts[0] !== 'PF1') {
    return { valid: false, reason: 'INVALID_FORMAT', isFallback: true };
  }

  // Case 1: Route Profile QR Card -> PF1.ROUTE.<routeCode>.<mac10>
  if (parts.length === 4 && parts[1] === 'ROUTE') {
    const routeCode = parts[2].toUpperCase();
    const providedMac = parts[3];
    if (!routeCode || !providedMac || providedMac.length !== 10) {
      return { valid: false, reason: 'INVALID_FORMAT', isFallback: true };
    }
    const expectedMac = computeMac(`PF1.ROUTE.${routeCode}`);
    const a = Buffer.from(providedMac);
    const b = Buffer.from(expectedMac);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, routeCode, reason: 'BAD_CHECKSUM', isFallback: true };
    }
    const canonical = getCanonicalBinByCode(routeCode);
    if (!canonical || canonical.isDisposal) {
      return { valid: false, routeCode, reason: 'DISPOSAL_FORBIDDEN', isFallback: true };
    }
    return { valid: true, type: 'ROUTE', routeCode: canonical.code };
  }

  // Case 2: Canonical Parcel + Order ID + Destination Code -> PF1.<parcelId>.<orderId>.<routeCode>.<mac10>
  if (parts.length === 5) {
    const parcelId = parts[1];
    const orderId = parts[2];
    const routeCode = parts[3].toUpperCase();
    const providedMac = parts[4];
    if (!parcelId || !orderId || !routeCode || !providedMac || providedMac.length !== 10) {
      return { valid: false, reason: 'INVALID_FORMAT', isFallback: true };
    }
    const expectedMac = computeMac(`PF1.${parcelId}.${orderId}.${routeCode}`);
    const a = Buffer.from(providedMac);
    const b = Buffer.from(expectedMac);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, parcelId, orderId, routeCode, reason: 'BAD_CHECKSUM', isFallback: true };
    }
    const canonical = getCanonicalBinByCode(routeCode);
    if (!canonical || canonical.isDisposal) {
      return { valid: false, parcelId, orderId, routeCode, reason: 'DISPOSAL_FORBIDDEN', isFallback: true };
    }
    return { valid: true, type: 'PARCEL', parcelId, orderId, routeCode: canonical.code };
  }

  // Case 3: Legacy Parcel with Route Code -> PF1.<parcelId>.<routeCode>.<mac10>
  if (parts.length === 4) {
    const parcelId = parts[1];
    const routeCode = parts[2].toUpperCase();
    const providedMac = parts[3];
    if (!parcelId || !routeCode || !providedMac || providedMac.length !== 10) {
      return { valid: false, reason: 'INVALID_FORMAT', isFallback: true };
    }
    const expectedMac = computeMac(`PF1.${parcelId}.${routeCode}`);
    const a = Buffer.from(providedMac);
    const b = Buffer.from(expectedMac);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, parcelId, routeCode, reason: 'BAD_CHECKSUM', isFallback: true };
    }
    const canonical = getCanonicalBinByCode(routeCode);
    if (!canonical || canonical.isDisposal) {
      return { valid: false, parcelId, routeCode, reason: 'DISPOSAL_FORBIDDEN', isFallback: true };
    }
    return { valid: true, type: 'PARCEL', parcelId, routeCode: canonical.code };
  }

  // Case 4: Legacy Parcel -> PF1.<parcelId>.<mac10>
  if (parts.length === 3) {
    const parcelId = parts[1];
    const providedMac = parts[2];
    if (!parcelId || !providedMac || providedMac.length !== 10) {
      return { valid: false, reason: 'INVALID_FORMAT', isFallback: true };
    }
    const expectedMac = computeMac(`PF1.${parcelId}`);
    const a = Buffer.from(providedMac);
    const b = Buffer.from(expectedMac);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, parcelId, reason: 'BAD_CHECKSUM', isFallback: true };
    }
    return { valid: true, type: 'PARCEL', parcelId };
  }

  return { valid: false, reason: 'INVALID_FORMAT', isFallback: true };
}

// ────────────────────────────────────────────────────────────
// Bin routing: strictly resolve canonical bin from stored order destination
// (Maharashtra -> Bin 1, Pune -> Bin 2, Delhi -> Bin 3; NEVER Disposal)
// ────────────────────────────────────────────────────────────
export function resolveRoutingBin(orderId: string): {
  binId: string;
  binNumber: number;
  binLabel: string;
  categoryName: string;
  routeCode: 'MAHARASHTRA' | 'PUNE' | 'DELHI';
  routeName: string;
} | null {
  const order = queryOne<{ id: string; destination_city: string; status: string }>(
    "SELECT id, destination_city, status FROM orders WHERE id = ?",
    [orderId]
  );
  if (!order || order.status === 'DISPOSED' || order.status === 'CANCELLED') {
    return null;
  }

  const canonical = resolveSortableBinForDestination(order.destination_city);
  if (!canonical || canonical.isDisposal) {
    return null;
  }

  const bin = queryOne<{ id: string; bin_number: number; label: string }>(
    "SELECT id, bin_number, label FROM bins WHERE id = ? AND is_active = 1 AND is_disposable_fallback = 0",
    [canonical.binId]
  );

  const binId = bin?.id || canonical.binId;
  const binNumber = bin?.bin_number || canonical.binNumber;
  const binLabel = canonical.displayName;

  return {
    binId,
    binNumber,
    binLabel,
    categoryName: canonical.displayName,
    routeCode: canonical.code as 'MAHARASHTRA' | 'PUNE' | 'DELHI',
    routeName: canonical.displayName
  };
}

// ────────────────────────────────────────────────────────────
// Label creation (idempotent, packed orders with valid destination only)
// ────────────────────────────────────────────────────────────
export interface LabelResult {
  parcel: {
    id: string;
    order_id: string;
    label_payload: string;
    status: string;
    label_print_count: number;
    assigned_bin_id: string | null;
  };
  labelPayload: string;
  bin: { number: number; label: string; category: string } | null;
  isNew: boolean;
}

export function createOrGetLabel(orderId: string): LabelResult {
  const order = queryOne<{ id: string; status: string; destination_city: string }>(
    "SELECT id, status, destination_city FROM orders WHERE id = ?",
    [orderId]
  );
  if (!order) throw new Error(`Order ${orderId} not found`);
  if (order.status === 'DISPOSED' || order.status === 'CANCELLED') {
    throw new Error(`Order ${orderId} is ${order.status} and cannot receive a shipping QR label`);
  }
  if (!['PICKED', 'PACKING', 'PACKED', 'ON_CONVEYOR', 'CONVEYOR_QUEUED', 'ROUTE_IDENTIFIED', 'SCANNED', 'DETECTED', 'AT_PICK_POINT', 'SORTING', 'SORTED', 'DISPATCHED', 'DELIVERED'].includes(order.status)) {
    throw new Error(`Order ${orderId} is ${order.status} — must be PICKED, PACKING, or PACKED before generating a label`);
  }

  const routing = resolveRoutingBin(orderId);
  if (!routing) {
    throw new Error(`Order ${orderId} destination "${order.destination_city}" is not valid for QR label generation (Maharashtra, Pune, Delhi only)`);
  }

  // Return existing label if already generated for this order
  const existing = queryOne<{
    id: string; order_id: string; label_payload: string; status: string;
    label_print_count: number; assigned_bin_id: string | null;
  }>("SELECT * FROM parcels WHERE order_id = ?", [orderId]);

  if (existing) {
    const verifiedExisting = verifyLabelPayload(existing.label_payload);
    if (verifiedExisting.valid && verifiedExisting.orderId === orderId && verifiedExisting.routeCode === routing.routeCode) {
      return {
        parcel: existing,
        labelPayload: existing.label_payload,
        bin: { number: routing.binNumber, label: routing.binLabel, category: routing.categoryName },
        isNew: false
      };
    }

    // Upgrade legacy 3/4-part label to canonical 5-part order-verified payload
    const upgradedPayload = generateLabelPayload(existing.id, routing.routeCode, orderId);
    const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
    run(
      "UPDATE parcels SET label_payload = ?, assigned_bin_id = ?, updated_at = ? WHERE id = ?",
      [upgradedPayload, routing.binId, now, existing.id]
    );
    run("UPDATE orders SET assigned_bin_id = ?, assigned_bin = ? WHERE id = ?", [
      routing.binId,
      routing.binLabel,
      orderId
    ]);
    return {
      parcel: { ...existing, label_payload: upgradedPayload, assigned_bin_id: routing.binId },
      labelPayload: upgradedPayload,
      bin: { number: routing.binNumber, label: routing.binLabel, category: routing.categoryName },
      isNew: false
    };
  }

  // Create new parcel
  return transaction(() => {
    const order = queryOne<{ id: string; status: string; destination_city: string }>(
      "SELECT id, status, destination_city FROM orders WHERE id = ?",
      [orderId]
    );
    if (!order) throw new Error(`Order ${orderId} not found`);
    if (order.status === 'DISPOSED' || order.status === 'CANCELLED') {
      throw new Error(`Order ${orderId} is ${order.status} and cannot receive a shipping QR label`);
    }
    if (!['PICKED', 'PACKING', 'PACKED', 'ON_CONVEYOR', 'CONVEYOR_QUEUED', 'ROUTE_IDENTIFIED', 'SCANNED', 'DETECTED', 'AT_PICK_POINT', 'SORTING', 'SORTED', 'DISPATCHED', 'DELIVERED'].includes(order.status)) {
      throw new Error(`Order ${orderId} is ${order.status} and must be PICKED, PACKING, or PACKED before generating a label`);
    }

    const routing = resolveRoutingBin(orderId);
    if (!routing || routing.binNumber === 4 || (routing.routeCode as string) === 'DISPOSAL') {
      throw new Error(`QR labels cannot be generated for Disposal or unsupported destination (${order.destination_city})`);
    }

    const parcelId = generateParcelId();
    const labelPayload = generateLabelPayload(parcelId, routing.routeCode, orderId);
    const now = new Date().toISOString().replace('T', ' ').substring(0, 19);

    run(
      `INSERT INTO parcels (id, order_id, label_version, label_payload, label_print_count,
       status, assigned_bin_id, created_at, updated_at)
       VALUES (?, ?, 1, ?, 0, 'LABELED', ?, ?, ?)`,
      [parcelId, orderId, labelPayload, routing.binId, now, now]
    );

    run("UPDATE orders SET assigned_bin_id = ?, assigned_bin = ? WHERE id = ?", [
      routing.binId,
      routing.binLabel,
      orderId
    ]);

    const parcel = {
      id: parcelId,
      order_id: orderId,
      label_payload: labelPayload,
      status: 'LABELED',
      label_print_count: 0,
      assigned_bin_id: routing.binId
    };

    return {
      parcel,
      labelPayload,
      bin: { number: routing.binNumber, label: routing.binLabel, category: routing.categoryName },
      isNew: true
    };
  });
}

export function recordLabelPrinted(parcelId: string, reason?: string): void {
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const parcel = queryOne<{ label_print_count: number; first_printed_at: string | null }>(
    "SELECT label_print_count, first_printed_at FROM parcels WHERE id = ?",
    [parcelId]
  );

  if (!parcel) throw new Error(`Parcel ${parcelId} not found`);

  if (!parcel.first_printed_at) {
    run(
      `UPDATE parcels SET label_print_count = label_print_count + 1, first_printed_at = ?, last_printed_at = ?, updated_at = ? WHERE id = ?`,
      [now, now, now, parcelId]
    );
  } else {
    run(
      `UPDATE parcels SET label_print_count = label_print_count + 1, last_printed_at = ?, updated_at = ? WHERE id = ?`,
      [now, now, parcelId]
    );
  }
}
