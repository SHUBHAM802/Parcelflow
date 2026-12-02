import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express, { Express } from 'express';
import request from 'supertest';
import { getDb, queryOne, query, run, saveDb } from '../src/server/db';
import { createApiRouter } from '../src/server/routes';
import { generateToken } from '../src/server/auth';
import { generateRouteQrPayload, verifyLabelPayload, resolveRoutingBin } from '../src/server/services/labelService';
import { processScan } from '../src/server/services/scanService';
import { loadConfig, getConfig } from '../src/server/config';

describe('Real Hardware Integration — 7-Servo Arm, 6 Route Profiles & Fallback Reject', () => {
  let app: Express;
  let adminToken: string;
  let operatorToken: string;
  let deviceToken: string;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.HARDWARE_MODE = 'real';
    loadConfig();
    await getDb();

    deviceToken = getConfig().DEVICE_TOKEN || 'parcelflow-device-token-secret-32ch-min';

    adminToken = generateToken({
      id: 'usr-admin-test',
      email: 'admin@parcelflow.com',
      role: 'admin',
      name: 'System Admin'
    });

    operatorToken = generateToken({
      id: 'usr-operator-test',
      email: 'operator@parcelflow.com',
      role: 'operator',
      name: 'Field Operator'
    });

    app = express();
    app.use(express.json());
    app.use('/api', createApiRouter(null));
  });

  // ────────────────────────────────────────────────────────────
  // 1. Destination Route Profiles
  // ────────────────────────────────────────────────────────────
  it('should have 3 canonical route profiles (MAHARASHTRA, PUNE, DELHI)', async () => {
    const res = await request(app)
      .get('/api/admin/route-profiles')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);

    const codes = res.body.map((r: any) => r.code);
    expect(codes).toContain('MAHARASHTRA');
    expect(codes).toContain('PUNE');
    expect(codes).toContain('DELHI');
  });

  // ────────────────────────────────────────────────────────────
  // 2. Physical Bins & 7-Servo Presets
  // ────────────────────────────────────────────────────────────
  it('should have 4 bins with active bins 1-3 and disposal bin 4', async () => {
    const bins = query<any>('SELECT * FROM bins WHERE is_active = 1 ORDER BY bin_number ASC');
    expect(bins.length).toBe(4);
    expect(bins.map((b: any) => b.label)).toEqual(['Maharashtra', 'Pune', 'Delhi', 'Disposal']);

    const bin4 = bins.find(b => b.bin_number === 4);
    expect(bin4.is_disposable_fallback).toBe(1);

    // Verify GET /api/admin/bins only exposes the canonical 4 bins
    const res = await request(app)
      .get('/api/admin/bins')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(4);

    // Verify 7-joint servo preset JSON for active bins
    for (const b of bins) {
      const preset = JSON.parse(b.servo_preset_json);
      expect(preset).toHaveProperty('base');
      expect(preset).toHaveProperty('shoulder');
      expect(preset).toHaveProperty('elbow');
    }
  });

  // ────────────────────────────────────────────────────────────
  // 3. Servo Joint Calibration
  // ────────────────────────────────────────────────────────────
  it('should return 7 PCA9685 joint calibration channels via admin API', async () => {
    const res = await request(app)
      .get('/api/admin/servo-calibration')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.length).toBe(7);

    const joint0 = res.body.find((j: any) => j.joint_index === 0);
    expect(joint0.joint_name).toContain('Base');
    expect(joint0.pca_channel).toBe(0);
    expect(joint0.servo_model).toBe('MG996R');

    const gripper = res.body.find((j: any) => j.joint_index === 5);
    expect(gripper.joint_name).toContain('Gripper');
    expect(gripper.pca_channel).toBe(5);
    expect(gripper.servo_model).toBe('MG90S');
  });

  it('should update calibration angles and limits for a joint', async () => {
    const res = await request(app)
      .put('/api/admin/servo-calibration/0')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        default_angle: 92,
        trim_offset: 2
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const updated = queryOne<any>('SELECT default_angle, trim_offset FROM servo_calibration WHERE joint_index = 0');
    expect(updated.default_angle).toBe(92);
    expect(updated.trim_offset).toBe(2);
  });

  // ────────────────────────────────────────────────────────────
  // 4. Cryptographic QR Route Cards
  // ────────────────────────────────────────────────────────────
  it('should generate and verify authentic signed QR route demonstration payloads', () => {
    const delPayload = generateRouteQrPayload('DELHI');
    expect(delPayload).toMatch(/^PF1\.ROUTE\.DELHI\.[a-f0-9]{10}$/);

    const verified = verifyLabelPayload(delPayload);
    expect(verified.valid).toBe(true);
    expect(verified.type).toBe('ROUTE');
    expect(verified.routeCode).toBe('DELHI');

    // Corrupted payload verification
    const corruptedPayload = delPayload.slice(0, -2) + 'xx';
    const badVerify = verifyLabelPayload(corruptedPayload);
    expect(badVerify.valid).toBe(false);
    expect(badVerify.reason).toBe('BAD_CHECKSUM');
  });

  // ────────────────────────────────────────────────────────────
  // 5. Hardware Endpoints with Device Token Authentication
  // ────────────────────────────────────────────────────────────
  it('should enforce X-Device-Token on /api/hardware/conveyor/state', async () => {
    // Missing token -> 401
    const noAuth = await request(app).get('/api/hardware/conveyor/state');
    expect(noAuth.status).toBe(401);

    // Valid device token -> 200
    const authed = await request(app)
      .get('/api/hardware/conveyor/state')
      .set('X-Device-Token', deviceToken);

    expect(authed.status).toBe(200);
    expect(authed.body).toHaveProperty('state');
    expect(authed.body).toHaveProperty('speedPct');
    expect(authed.body).toHaveProperty('revision');
  });

  it('should accept ESP32 heartbeat with 7-servo arm telemetry', async () => {
    const res = await request(app)
      .post('/api/hardware/heartbeat')
      .set('X-Device-Token', deviceToken)
      .send({
        deviceId: 'arm-esp32',
        firmware: 'v2.1.0-arm7-pca9685',
        rssi: -55,
        state: {
          arm: 'READY',
          action: 'IDLE',
          angles: { Base: 90, Shoulder: 85, Elbow: 105, Gripper: 50 }
        }
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  // ────────────────────────────────────────────────────────────
  // 6. Disposable Fallback Routing for Fallback Route Cards
  // ────────────────────────────────────────────────────────────
  it('should reject Disposal route QR payload generation', () => {
    // Disposal labels must not be generated — this is a core security invariant
    expect(() => generateRouteQrPayload('DISPOSAL')).toThrow(/Disposal or unsupported/);
  });

  it('should verify canonical route profile QR cards are valid and accepted by verifyLabelPayload', async () => {
    const res = await request(app)
      .get('/api/admin/route-profiles')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.length).toBe(3);
    for (const profile of res.body) {
      const verified = verifyLabelPayload(profile.qr_code_payload);
      expect(verified.valid, `Route card for ${profile.code} must be valid`).toBe(true);
      expect(verified.type).toBe('ROUTE');
    }
  });

  it('should record Disposal (Bin 4) events cleanly and increment disposal count once', async () => {
    const orderId = `ORD-DISP-${Date.now()}`;
    const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
    run(
      `INSERT INTO orders (id, customer_id, destination_city, status, payment_status, subtotal, gst_amount, total_amount, created_at, updated_at)
       VALUES (?, 'usr-customer-1', 'Maharashtra', 'PACKED', 'PAID', 1000, 180, 1180, ?, ?)`,
      [orderId, now, now]
    );

    const beforeBin = queryOne<{ parcel_count: number }>("SELECT parcel_count FROM bins WHERE id = 'bin-4'");
    const dispRes = await request(app)
      .post('/api/warehouse/disposal')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({
        orderId,
        source: 'PACKING_TABLE',
        reason: 'Damaged outer packaging test'
      });

    expect(dispRes.status).toBe(200);
    expect(dispRes.body.success).toBe(true);
    expect(dispRes.body.bin?.number).toBe(4);

    const afterOrder = queryOne<{ status: string; assigned_bin_id: string }>('SELECT status, assigned_bin_id FROM orders WHERE id = ?', [orderId]);
    expect(afterOrder?.status).toBe('DISPOSED');
    expect(afterOrder?.assigned_bin_id).toBe('bin-4');

    const afterBin = queryOne<{ parcel_count: number }>("SELECT parcel_count FROM bins WHERE id = 'bin-4'");
    expect(afterBin?.parcel_count).toBe((beforeBin?.parcel_count || 0) + 1);

    const audit = queryOne<{ event_type: string }>("SELECT event_type FROM audit_logs WHERE order_id = ? AND event_type = 'ORDER_DISPOSED'", [orderId]);
    expect(audit?.event_type).toBe('ORDER_DISPOSED');
  });

  it('should create demo orders only for Maharashtra, Pune, or Delhi and expose audit logs', async () => {
    const demoRes = await request(app)
      .post('/api/operator/demo-order')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({});

    expect(demoRes.status).toBe(200);
    expect(demoRes.body.success).toBe(true);
    expect(['Maharashtra', 'Pune', 'Delhi']).toContain(demoRes.body.destinationCity);
    expect(demoRes.body.labelPayload).toMatch(/^PF1\./);

    const logsRes = await request(app)
      .get('/api/warehouse/audit-logs')
      .set('Authorization', `Bearer ${operatorToken}`);
    expect(logsRes.status).toBe(200);
    expect(Array.isArray(logsRes.body)).toBe(true);
    expect(logsRes.body.length).toBeGreaterThan(0);
    expect(logsRes.body[0]).toHaveProperty('category');
    expect(logsRes.body[0]).toHaveProperty('entity_id');
    expect(logsRes.body[0]).toHaveProperty('actor');
  });
});
