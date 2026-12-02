import { describe, it, expect, vi } from 'vitest';
import {
  formatCameraStartupError,
  isVirtualCameraLabel,
  selectPreferredCameraDevice,
  stopMediaStreamTracks
} from '../src/portals/operator/components/cameraUtils';

describe('USB Webcam Selection, Error Handling & Cleanup', () => {
  it('prefers external USB webcam over integrated HP webcam and never auto-selects OBS Virtual Camera', () => {
    const devices = [
      { deviceId: 'hp-int-id', label: 'HP Wide Vision HD Camera (30c9:0069)' },
      { deviceId: 'obs-virt-id', label: 'OBS Virtual Camera' },
      { deviceId: 'usb-hd-id', label: 'HD camera (1903:8328)' }
    ];

    const chosen = selectPreferredCameraDevice(devices);
    expect(chosen?.deviceId).toBe('usb-hd-id');
    expect(chosen?.label).toBe('HD camera (1903:8328)');
  });

  it('never picks OBS Virtual Camera when only an integrated physical camera exists', () => {
    const devices = [
      { deviceId: 'obs-virt-id', label: 'OBS Virtual Camera' },
      { deviceId: 'hp-int-id', label: 'HP Wide Vision HD Camera (30c9:0069)' }
    ];

    const chosen = selectPreferredCameraDevice(devices);
    expect(chosen?.deviceId).toBe('hp-int-id');
    expect(isVirtualCameraLabel('OBS Virtual Camera')).toBe(true);
    expect(isVirtualCameraLabel('HD camera (1903:8328)')).toBe(false);
  });

  it('returns null when no video input devices exist', () => {
    expect(selectPreferredCameraDevice([])).toBeNull();
  });

  it('maps all browser camera startup error types with accurate status and actionable messages', () => {
    expect(formatCameraStartupError({ name: 'NotAllowedError' }).status).toBe('ERROR');
    expect(formatCameraStartupError({ name: 'NotAllowedError' }).message).toContain('permission denied');

    expect(formatCameraStartupError({ name: 'NotFoundError' }).status).toBe('DISCONNECTED');
    expect(formatCameraStartupError({ name: 'NotFoundError' }).message).toContain('missing');

    expect(formatCameraStartupError({ name: 'NotReadableError' }).status).toBe('ERROR');
    expect(formatCameraStartupError({ name: 'NotReadableError' }).message).toContain('busy');

    expect(formatCameraStartupError({ name: 'OverconstrainedError' }).status).toBe('ERROR');
    expect(formatCameraStartupError({ name: 'OverconstrainedError' }).message).toContain('constraints');

    expect(formatCameraStartupError({ name: 'AbortError' }).status).toBe('ERROR');
    expect(formatCameraStartupError({ name: 'AbortError' }).message).toContain('interrupted');

    expect(formatCameraStartupError({ name: 'SecurityError' }).status).toBe('ERROR');
    expect(formatCameraStartupError({ name: 'SecurityError' }).message).toContain('HTTPS');

    expect(formatCameraStartupError({ name: 'TimeoutError' }).status).toBe('ERROR');
    expect(formatCameraStartupError({ name: 'TimeoutError' }).message).toContain('10 seconds');
  });

  it('stops every MediaStreamTrack safely during camera switch or unmount', () => {
    const stopA = vi.fn();
    const stopB = vi.fn(() => {
      throw new Error('track already ended');
    });
    const fakeStream = {
      getTracks: () => [{ stop: stopA }, { stop: stopB }]
    } as unknown as MediaStream;

    expect(() => stopMediaStreamTracks(fakeStream)).not.toThrow();
    expect(stopA).toHaveBeenCalledTimes(1);
    expect(stopB).toHaveBeenCalledTimes(1);
    expect(() => stopMediaStreamTracks(null)).not.toThrow();
  });
});
