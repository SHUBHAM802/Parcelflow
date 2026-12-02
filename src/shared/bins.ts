export type CanonicalBinCode = 'MAHARASHTRA' | 'PUNE' | 'DELHI' | 'DISPOSAL';
export type CustomerDestination = 'Maharashtra' | 'Pune' | 'Delhi';
export type CanonicalRouteShortCode = 'MH' | 'PN' | 'DEL';

export interface ServoPresetAngles {
  base: number;
  shoulder: number;
  elbow: number;
  wrist_pitch: number;
  wrist_roll: number;
  gripper: number;
  aux: number;
}

export interface CanonicalBinSpec {
  binId: 'bin-1' | 'bin-2' | 'bin-3' | 'bin-4';
  binNumber: 1 | 2 | 3 | 4;
  code: CanonicalBinCode;
  displayName: 'Maharashtra' | 'Pune' | 'Delhi' | 'Disposal';
  label: string;
  routeCode: CanonicalRouteShortCode | 'DISPOSAL';
  routeProfileId: string;
  isDisposal: boolean;
  customerSelectable: boolean;
  defaultServoPreset: ServoPresetAngles;
  color: {
    badgeClass: string;
    cardClass: string;
    dotClass: string;
    accentHex: string;
  };
}

export const CUSTOMER_DESTINATIONS: readonly CustomerDestination[] = [
  'Maharashtra',
  'Pune',
  'Delhi'
] as const;

export const CANONICAL_BINS: readonly CanonicalBinSpec[] = [
  {
    binId: 'bin-1',
    binNumber: 1,
    code: 'MAHARASHTRA',
    displayName: 'Maharashtra',
    label: 'Maharashtra',
    routeCode: 'MH',
    routeProfileId: 'prof-maharashtra',
    isDisposal: false,
    customerSelectable: true,
    defaultServoPreset: {
      base: 35,
      shoulder: 80,
      elbow: 110,
      wrist_pitch: 85,
      wrist_roll: 90,
      gripper: 110,
      aux: 90
    },
    color: {
      badgeClass: 'bg-indigo-50 text-indigo-800 border-indigo-200',
      cardClass: 'border-indigo-200/80 bg-indigo-50/40',
      dotClass: 'bg-indigo-600',
      accentHex: '#4f46e5'
    }
  },
  {
    binId: 'bin-2',
    binNumber: 2,
    code: 'PUNE',
    displayName: 'Pune',
    label: 'Pune',
    routeCode: 'PN',
    routeProfileId: 'prof-pune',
    isDisposal: false,
    customerSelectable: true,
    defaultServoPreset: {
      base: 65,
      shoulder: 85,
      elbow: 110,
      wrist_pitch: 85,
      wrist_roll: 90,
      gripper: 110,
      aux: 90
    },
    color: {
      badgeClass: 'bg-teal-50 text-teal-800 border-teal-200',
      cardClass: 'border-teal-200/80 bg-teal-50/40',
      dotClass: 'bg-teal-600',
      accentHex: '#0d9488'
    }
  },
  {
    binId: 'bin-3',
    binNumber: 3,
    code: 'DELHI',
    displayName: 'Delhi',
    label: 'Delhi',
    routeCode: 'DEL',
    routeProfileId: 'prof-delhi',
    isDisposal: false,
    customerSelectable: true,
    defaultServoPreset: {
      base: 95,
      shoulder: 90,
      elbow: 110,
      wrist_pitch: 85,
      wrist_roll: 90,
      gripper: 110,
      aux: 90
    },
    color: {
      badgeClass: 'bg-sky-50 text-sky-800 border-sky-200',
      cardClass: 'border-sky-200/80 bg-sky-50/40',
      dotClass: 'bg-sky-600',
      accentHex: '#0284c7'
    }
  },
  {
    binId: 'bin-4',
    binNumber: 4,
    code: 'DISPOSAL',
    displayName: 'Disposal',
    label: 'Disposal',
    routeCode: 'DISPOSAL',
    routeProfileId: 'prof-disposal',
    isDisposal: true,
    customerSelectable: false,
    defaultServoPreset: {
      base: 155,
      shoulder: 70,
      elbow: 120,
      wrist_pitch: 70,
      wrist_roll: 90,
      gripper: 120,
      aux: 90
    },
    color: {
      badgeClass: 'bg-rose-50 text-rose-800 border-rose-200',
      cardClass: 'border-rose-300 bg-rose-50/50',
      dotClass: 'bg-rose-600',
      accentHex: '#e11d48'
    }
  }
] as const;

export const SORTABLE_DESTINATION_BINS: readonly CanonicalBinSpec[] = CANONICAL_BINS.filter(b => !b.isDisposal);

export const DISPOSAL_BIN: CanonicalBinSpec = CANONICAL_BINS[3];

export interface FixedDestinationQrSpec {
  binId: 'bin-1' | 'bin-2' | 'bin-3';
  binNumber: 1 | 2 | 3;
  destination: 'Pune' | 'Maharashtra' | 'Delhi';
  payload: 'PUNE' | 'MAHARASHTRA' | 'DELHI';
  code: 'PN' | 'MH' | 'DEL';
  imageUrl: string;
}

export const FIXED_DESTINATION_QR_LABELS: readonly FixedDestinationQrSpec[] = [
  {
    binId: 'bin-2',
    binNumber: 2,
    destination: 'Pune',
    payload: 'PUNE',
    code: 'PN',
    imageUrl: '/labels/pune_qr_label.png'
  },
  {
    binId: 'bin-1',
    binNumber: 1,
    destination: 'Maharashtra',
    payload: 'MAHARASHTRA',
    code: 'MH',
    imageUrl: '/labels/maharashtra_qr_label.png'
  },
  {
    binId: 'bin-3',
    binNumber: 3,
    destination: 'Delhi',
    payload: 'DELHI',
    code: 'DEL',
    imageUrl: '/labels/delhi_qr_label.png'
  }
] as const;

export function normalizeFixedDestinationPayload(input?: string | null): FixedDestinationQrSpec | null {
  if (!input || typeof input !== 'string') return null;
  const norm = input.trim().toUpperCase();
  if (norm === 'PUNE') return FIXED_DESTINATION_QR_LABELS[0];
  if (norm === 'MAHARASHTRA') return FIXED_DESTINATION_QR_LABELS[1];
  if (norm === 'DELHI') return FIXED_DESTINATION_QR_LABELS[2];
  return null;
}

export function normalizeCustomerDestination(input?: string | null): CustomerDestination | null {
  if (!input || typeof input !== 'string') return null;
  const norm = input.trim().toUpperCase();
  if (norm === 'MAHARASHTRA' || norm === 'MH') return 'Maharashtra';
  if (norm === 'PUNE' || norm === 'PN') return 'Pune';
  if (norm === 'DELHI' || norm === 'DEL') return 'Delhi';
  return null;
}

export function normalizeCanonicalBinCode(input?: string | null): CanonicalBinCode | null {
  if (!input || typeof input !== 'string') return null;
  const norm = input.trim().toUpperCase();
  if (norm === 'MAHARASHTRA' || norm === 'MH' || norm === 'BIN-1' || norm === '1' || norm.includes('MAHARASHTRA')) {
    return 'MAHARASHTRA';
  }
  if (norm === 'PUNE' || norm === 'PN' || norm === 'BIN-2' || norm === '2' || norm.includes('PUNE')) {
    return 'PUNE';
  }
  if (norm === 'DELHI' || norm === 'DEL' || norm === 'BIN-3' || norm === '3' || norm.includes('DELHI')) {
    return 'DELHI';
  }
  if (norm === 'DISPOSAL' || norm === 'DISP' || norm === 'DISPOSABLE' || norm === 'FALLBACK' || norm === 'BIN-4' || norm === '4' || norm.includes('DISPOS')) {
    return 'DISPOSAL';
  }
  return null;
}

export function getCanonicalBinById(binId?: string | null): CanonicalBinSpec | null {
  if (!binId) return null;
  return CANONICAL_BINS.find(b => b.binId === binId) || null;
}

export function getCanonicalBinByNumber(binNumber?: number | null): CanonicalBinSpec | null {
  if (!binNumber) return null;
  return CANONICAL_BINS.find(b => b.binNumber === binNumber) || null;
}

export function getCanonicalBinByCode(codeOrLabel?: string | null): CanonicalBinSpec | null {
  const code = normalizeCanonicalBinCode(codeOrLabel);
  if (!code) return null;
  return CANONICAL_BINS.find(b => b.code === code) || null;
}

export function resolveSortableBinForDestination(destination?: string | null): CanonicalBinSpec | null {
  const validDest = normalizeCustomerDestination(destination);
  if (!validDest) return null;
  return SORTABLE_DESTINATION_BINS.find(b => b.displayName === validDest) || null;
}

export function getCanonicalDisplayName(codeOrDestination?: string | null): string {
  const spec = getCanonicalBinById(codeOrDestination) || getCanonicalBinByCode(codeOrDestination);
  return spec ? spec.displayName : (codeOrDestination || 'Unknown');
}
