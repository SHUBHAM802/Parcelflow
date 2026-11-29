export interface QrPayloadInput {
  orderId: string;
  itemName?: string;
  destinationCity: string;
  binLabel: string;
}

export interface ParsedQrResult {
  valid: boolean;
  isEmptyOrMissing: boolean;
  orderId: string | null;
  itemName: string | null;
  destinationCity: string | null;
  binLabel: string | null;
  raw: string;
  reason?: 'NO_QR_CODE' | 'INVALID_QR_FORMAT';
}

export interface DestinationMapping {
  city: string;
  bin_label: string;
  servo_deflection_angle?: number;
  pin_mapping?: number;
}

export interface HardwareChecklistState {
  order_id: string;
  qr_code_data: string;
  ir1_detected: boolean;
  ir1_at: string | null;
  camera_scanned: boolean;
  qr_verified: boolean;
  scanned_qr_text: string | null;
  camera_at: string | null;
  ir3_detected: boolean;
  ir3_at: string | null;
  robo_sorted: boolean;
  robo_at: string | null;
  is_trashed: boolean;
}

const TRASH_MARKERS = new Set(['', 'NO_QR', 'EMPTY', 'EMPTY_BOX', 'NONE', 'NULL', 'TRASH']);

export function resolveDestinationBin(
  city?: string | null,
  destinations?: DestinationMapping[]
): string {
  const clean = (city || '').trim().toLowerCase();
  if (!clean || clean.includes('disposal') || clean.includes('trash') || clean.includes('dustbin') || clean === 'empty') {
    return 'BOX D';
  }

  if (destinations && destinations.length > 0) {
    const exact = destinations.find((d) => d.city.trim().toLowerCase() === clean);
    if (exact) return exact.bin_label;
  }

  if (clean === 'pune') return 'BOX A';
  if (clean === 'maharashtra' || clean === 'mumbai' || clean === 'nagpur' || clean === 'nashik') return 'BOX B';
  if (clean === 'delhi' || clean === 'new delhi') return 'BOX C';
  return 'BOX C';
}

export function getServoAngleForBin(binLabel: string, destinations?: DestinationMapping[]): number {
  const match = destinations?.find((d) => d.bin_label.toUpperCase() === binLabel.toUpperCase());
  if (match && typeof match.servo_deflection_angle === 'number') {
    return match.servo_deflection_angle;
  }
  switch (binLabel.toUpperCase()) {
    case 'BOX A':
      return 30;
    case 'BOX B':
      return 75;
    case 'BOX C':
      return 120;
    case 'BOX D':
    default:
      return 165;
  }
}

export function buildOrderQrPayload(input: QrPayloadInput): string {
  const safeItem = (input.itemName || 'Parcel Item').replace(/\|/g, '-').trim();
  const safeCity = (input.destinationCity || 'Pune').replace(/\|/g, '-').trim();
  const safeBin = (input.binLabel || resolveDestinationBin(safeCity)).replace(/\|/g, '-').trim();
  return `PF|${input.orderId.trim()}|${safeItem}|${safeCity}|${safeBin}`;
}

export function parseQrPayload(rawInput?: string | null): ParsedQrResult {
  const raw = (rawInput ?? '').trim();
  if (!raw || TRASH_MARKERS.has(raw.toUpperCase())) {
    return {
      valid: false,
      isEmptyOrMissing: true,
      orderId: null,
      itemName: null,
      destinationCity: null,
      binLabel: 'BOX D',
      raw,
      reason: 'NO_QR_CODE'
    };
  }

  // Format 1: PF|ORD-10241|12V 1A SMPS|Pune|BOX A
  if (raw.startsWith('PF|')) {
    const parts = raw.split('|');
    if (parts.length >= 2 && parts[1].trim()) {
      const orderId = parts[1].trim();
      const itemName = parts[2]?.trim() || null;
      const destinationCity = parts[3]?.trim() || null;
      const binLabel = parts[4]?.trim() || (destinationCity ? resolveDestinationBin(destinationCity) : null);
      return {
        valid: true,
        isEmptyOrMissing: false,
        orderId,
        itemName,
        destinationCity,
        binLabel,
        raw
      };
    }
  }

  // Format 2: JSON payload
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsed = JSON.parse(raw);
      const orderId = parsed.orderId || parsed.order_id || parsed.id;
      if (typeof orderId === 'string' && orderId.trim()) {
        const destinationCity = parsed.destinationCity || parsed.city || null;
        const binLabel = parsed.binLabel || parsed.bin || (destinationCity ? resolveDestinationBin(destinationCity) : null);
        return {
          valid: true,
          isEmptyOrMissing: false,
          orderId: orderId.trim(),
          itemName: parsed.itemName || parsed.item || null,
          destinationCity,
          binLabel,
          raw
        };
      }
    } catch {
      // fall through to invalid check
    }
  }

  // Format 3: Direct Order ID like ORD-10241
  const ordMatch = raw.match(/^(ORD-\d+)$/i);
  if (ordMatch) {
    return {
      valid: true,
      isEmptyOrMissing: false,
      orderId: ordMatch[1].toUpperCase(),
      itemName: null,
      destinationCity: null,
      binLabel: null,
      raw
    };
  }

  return {
    valid: false,
    isEmptyOrMissing: false,
    orderId: null,
    itemName: null,
    destinationCity: null,
    binLabel: null,
    raw,
    reason: 'INVALID_QR_FORMAT'
  };
}

export function createInitialChecklist(orderId: string, qrCodeData: string): HardwareChecklistState {
  return {
    order_id: orderId,
    qr_code_data: qrCodeData,
    ir1_detected: false,
    ir1_at: null,
    camera_scanned: false,
    qr_verified: false,
    scanned_qr_text: null,
    camera_at: null,
    ir3_detected: false,
    ir3_at: null,
    robo_sorted: false,
    robo_at: null,
    is_trashed: false
  };
}

export function applyChecklistEvent(
  current: HardwareChecklistState,
  event:
    | { type: 'IR1_DETECTED'; timestamp: string }
    | { type: 'QR_VERIFIED'; qrText: string; timestamp: string }
    | { type: 'NO_QR_TRASH'; timestamp: string }
    | { type: 'IR3_DETECTED'; timestamp: string }
    | { type: 'ROBO_SORTED'; timestamp: string }
): HardwareChecklistState {
  switch (event.type) {
    case 'IR1_DETECTED':
      return {
        ...current,
        ir1_detected: true,
        ir1_at: current.ir1_at || event.timestamp
      };
    case 'QR_VERIFIED':
      return {
        ...current,
        ir1_detected: true,
        camera_scanned: true,
        qr_verified: true,
        is_trashed: false,
        scanned_qr_text: event.qrText,
        camera_at: event.timestamp
      };
    case 'NO_QR_TRASH':
      return {
        ...current,
        camera_scanned: true,
        qr_verified: false,
        is_trashed: true,
        scanned_qr_text: 'NO_QR_DETECTED',
        camera_at: event.timestamp
      };
    case 'IR3_DETECTED':
      return {
        ...current,
        ir3_detected: true,
        ir3_at: current.ir3_at || event.timestamp
      };
    case 'ROBO_SORTED':
      return {
        ...current,
        ir3_detected: true,
        robo_sorted: true,
        robo_at: event.timestamp
      };
  }
}
