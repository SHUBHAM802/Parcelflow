export type CameraUiErrorStatus = 'DISCONNECTED' | 'ERROR';

const VIRTUAL_CAMERA_PATTERNS = [
  'obs',
  'virtual',
  'snap camera',
  'manycam',
  'droidcam',
  'iriun',
  'youcam',
  'splitcam',
  'xsplit'
];

const INTEGRATED_CAMERA_PATTERNS = [
  'hp wide vision',
  'integrated',
  'built-in',
  'internal',
  'facetime',
  'front camera'
];

const EXTERNAL_CAMERA_PATTERNS = [
  'usb',
  'external',
  'rear',
  'back',
  'environment',
  'inspection'
];

export function isVirtualCameraLabel(label?: string | null): boolean {
  const norm = (label || '').toLowerCase();
  return VIRTUAL_CAMERA_PATTERNS.some(pat => norm.includes(pat));
}

export function isIntegratedCameraLabel(label?: string | null): boolean {
  const norm = (label || '').toLowerCase();
  return INTEGRATED_CAMERA_PATTERNS.some(pat => norm.includes(pat));
}

/**
 * Select the best camera from enumerated videoinput devices:
 * 1. Prefer explicit external/USB physical cameras.
 * 2. Next prefer any non-virtual, non-integrated physical camera (e.g. "HD camera (1903:8328)").
 * 3. Next prefer any remaining physical camera (e.g. integrated laptop webcam).
 * 4. Never auto-select OBS / Virtual Camera when a physical camera exists.
 */
export function selectPreferredCameraDevice<T extends Pick<MediaDeviceInfo, 'deviceId' | 'label'>>(
  devices: readonly T[]
): T | null {
  if (!devices || devices.length === 0) return null;

  const physical = devices.filter(d => !isVirtualCameraLabel(d.label));
  if (physical.length === 0) {
    return devices[0];
  }

  const explicitExternal = physical.find(d => {
    const norm = (d.label || '').toLowerCase();
    return EXTERNAL_CAMERA_PATTERNS.some(pat => norm.includes(pat));
  });
  if (explicitExternal) return explicitExternal;

  const nonIntegratedPhysical = physical.find(d => !isIntegratedCameraLabel(d.label));
  if (nonIntegratedPhysical) return nonIntegratedPhysical;

  return physical[0];
}

export function formatCameraStartupError(err: any): {
  message: string;
  status: CameraUiErrorStatus;
} {
  const name = String(err?.name || '');
  const rawMessage = String(err?.message || '');

  switch (name) {
    case 'NotAllowedError':
      return {
        message: 'Camera permission denied. Allow camera access in your browser site permissions and retry.',
        status: 'ERROR'
      };
    case 'NotFoundError':
      return {
        message: 'Camera missing or disconnected. Verify the USB webcam is plugged in and retry.',
        status: 'DISCONNECTED'
      };
    case 'NotReadableError':
      return {
        message: 'Camera busy or hardware/driver error. Close other apps using the webcam (e.g. OBS/Zoom/Teams) and retry.',
        status: 'ERROR'
      };
    case 'OverconstrainedError':
      return {
        message: 'Selected camera does not support the requested resolution or device constraints. Try another camera.',
        status: 'ERROR'
      };
    case 'AbortError':
      return {
        message: 'Camera startup was interrupted before streaming began. Click Start Camera to retry.',
        status: 'ERROR'
      };
    case 'SecurityError':
      return {
        message: 'Browser security restrictions blocked camera access. Open ParcelFlow over HTTPS or localhost.',
        status: 'ERROR'
      };
    case 'TimeoutError':
      return {
        message: 'Camera startup timed out after 10 seconds without producing video frames. Check USB cable/driver and retry.',
        status: 'ERROR'
      };
    default:
      return {
        message: `Camera error: ${rawMessage || 'Unable to start video stream.'}`,
        status: 'ERROR'
      };
  }
}

export function stopMediaStreamTracks(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {}
    }
  } catch {}
}
