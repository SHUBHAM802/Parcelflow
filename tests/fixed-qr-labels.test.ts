import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import express from 'express';
import request from 'supertest';
import { Server as SocketIOServer } from 'socket.io';
import http from 'http';
import {
  MultiFormatReader,
  BinaryBitmap,
  HybridBinarizer,
  RGBLuminanceSource,
  BarcodeFormat,
  DecodeHintType
} from '@zxing/library';
import { getDb, queryOne, run } from '../src/server/db';
import { loadConfig } from '../src/server/config';
import { generateToken } from '../src/server/auth';
import { createApiRouter } from '../src/server/routes';
import { verifyLabelPayload } from '../src/server/services/labelService';
import { normalizeFixedDestinationPayload } from '../src/shared/bins';
import { processScan } from '../src/server/services/scanService';

function decodeQrFromPngFile(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];

  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const pixels = Buffer.alloc(height * stride);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowIn + x];
      const a = x >= bpp ? pixels[rowOut + x - bpp] : 0;
      const b = y > 0 ? pixels[rowOut - stride + x] : 0;
      const c = x >= bpp && y > 0 ? pixels[rowOut - stride + x - bpp] : 0;
      let recon = val;
      if (filter === 1) recon = (val + a) & 0xff;
      else if (filter === 2) recon = (val + b) & 0xff;
      else if (filter === 3) recon = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon = (val + paeth(a, b, c)) & 0xff;
      pixels[rowOut + x] = recon;
    }
  }

  const luminances = new Uint8ClampedArray(width * height);
  for (let i = 0; i < width * height; i++) {
    const off = i * bpp;
    luminances[i] = bpp >= 3
      ? Math.round(0.299 * pixels[off] + 0.587 * pixels[off + 1] + 0.114 * pixels[off + 2])
      : pixels[off];
  }

  const source = new RGBLuminanceSource(luminances, width, height);
  const bitmap = new BinaryBitmap(new HybridBinarizer(source));
  const reader = new MultiFormatReader();
  const hints = new Map();
  hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.QR_CODE]);
  hints.set(DecodeHintType.TRY_HARDER, true);
  return reader.decode(bitmap, hints).getText();
}

describe('Fixed Destination QR Labels & Live Verification', () => {
  let app: express.Express;
  let httpServer: http.Server;
  let io: SocketIOServer;
  let operatorToken: string;
  let customerToken: string;
  const createdOrderIds: string[] = [];

  beforeAll(async () => {
    loadConfig();
    await getDb();
    app = express();
    app.use(express.json());
    httpServer = http.createServer(app);
    io = new SocketIOServer(httpServer);
    app.use('/api', createApiRouter(io));

    operatorToken = generateToken({
      id: 'usr-operator-1',
      email: 'operator@parcelflow.com',
      role: 'operator',
      name: 'Operator Test'
    });
    customerToken = generateToken({
      id: 'usr-customer-1',
      email: 'rahul@parcelflow.com',
      role: 'customer',
      name: 'Customer Test'
    });
  });

  afterAll(() => {
    for (const oid of createdOrderIds) {
      run('DELETE FROM scan_events WHERE parcel_id IN (SELECT id FROM parcels WHERE order_id = ?)', [oid]);
      run('DELETE FROM hardware_commands WHERE parcel_id IN (SELECT id FROM parcels WHERE order_id = ?)', [oid]);
      run('DELETE FROM destination_verifications WHERE order_id = ?', [oid]);
      run('DELETE FROM parcels WHERE order_id = ?', [oid]);
      run('DELETE FROM order_status_history WHERE order_id = ?', [oid]);
      run('DELETE FROM orders WHERE id = ?', [oid]);
    }
    run("DELETE FROM pipeline_state WHERE key = 'active_verification_order_id'");
    io.close();
    httpServer.close();
  });

  function insertOrder(orderId: string, destinationCity: string, status = 'PACKED') {
    createdOrderIds.push(orderId);
    run(
      `INSERT INTO orders (id, customer_id, address_id, destination_city, status, payment_status, subtotal, gst_amount, total_amount)
       VALUES (?, 'usr-customer-1', 'addr-1', ?, ?, 'PAID', 500, 90, 590)`,
      [orderId, destinationCity, status]
    );
  }

  it('decodes all three supplied PNG images from public/labels/ to exact payloads', () => {
    const labelsDir = path.join(process.cwd(), 'public', 'labels');
    expect(decodeQrFromPngFile(path.join(labelsDir, 'pune_qr_label.png'))).toBe('PUNE');
    expect(decodeQrFromPngFile(path.join(labelsDir, 'maharashtra_qr_label.png'))).toBe('MAHARASHTRA');
    expect(decodeQrFromPngFile(path.join(labelsDir, 'delhi_qr_label.png'))).toBe('DELHI');
  });

  it('normalizes fixed destination payloads case-insensitively and blocks DISPOSAL QR', () => {
    expect(normalizeFixedDestinationPayload('  pune ')?.code).toBe('PN');
    expect(normalizeFixedDestinationPayload('Maharashtra')?.code).toBe('MH');
    expect(normalizeFixedDestinationPayload('DELHI')?.code).toBe('DEL');
    expect(normalizeFixedDestinationPayload('DISPOSAL')).toBeNull();

    const disposalCheck = verifyLabelPayload('DISPOSAL');
    expect(disposalCheck.valid).toBe(false);
    expect(disposalCheck.reason).toBe('DISPOSAL_FORBIDDEN');
  });

  it('verifies decoded Pune, Maharashtra, and Delhi QR payloads per active order without global leak', async () => {
    const puneOrder = `ORD-FX-PN-${Date.now()}`;
    const mhOrder = `ORD-FX-MH-${Date.now()}`;
    const delOrder = `ORD-FX-DEL-${Date.now()}`;
    insertOrder(puneOrder, 'Pune');
    insertOrder(mhOrder, 'Maharashtra');
    insertOrder(delOrder, 'Delhi');

    const labelsDir = path.join(process.cwd(), 'public', 'labels');
    const punePayload = decodeQrFromPngFile(path.join(labelsDir, 'pune_qr_label.png'));
    const mhPayload = decodeQrFromPngFile(path.join(labelsDir, 'maharashtra_qr_label.png'));
    const delPayload = decodeQrFromPngFile(path.join(labelsDir, 'delhi_qr_label.png'));

    // Verify Pune order with Pune PNG
    await request(app)
      .post('/api/operator/labels/active-order')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({ orderId: puneOrder })
      .expect(200);

    const scanPune = await request(app)
      .post('/api/warehouse/scan')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({ payload: punePayload, orderId: puneOrder, source: 'browser_camera' })
      .expect(200);
    expect(scanPune.body.result).toBe('ACCEPTED');
    expect(scanPune.body.verificationStatus).toBe('VERIFIED');
    expect(scanPune.body.scannedCode).toBe('PN');
    expect(scanPune.body.bin?.number).toBe(2);

    // Duplicate scan on already verified order is blocked
    const dupPune = await request(app)
      .post('/api/warehouse/scan')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({ payload: punePayload, orderId: puneOrder, source: 'browser_camera' })
      .expect(200);
    expect(dupPune.body.result).toBe('DUPLICATE');

    // Switching to Maharashtra order must start NOT_SCANNED (not globally verified!)
    const mhStateBefore = await request(app)
      .get(`/api/operator/labels/verification?orderId=${mhOrder}`)
      .set('Authorization', `Bearer ${operatorToken}`)
      .expect(200);
    expect(mhStateBefore.body.verification.status).toBe('NOT_SCANNED');
    expect(mhStateBefore.body.labels).toHaveLength(3);

    const scanMh = await request(app)
      .post('/api/warehouse/scan')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({ payload: mhPayload, orderId: mhOrder, source: 'browser_camera' })
      .expect(200);
    expect(scanMh.body.result).toBe('ACCEPTED');
    expect(scanMh.body.scannedCode).toBe('MH');
    expect(scanMh.body.bin?.number).toBe(1);

    // Verify Delhi order with Delhi PNG
    const scanDel = await request(app)
      .post('/api/warehouse/scan')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({ payload: delPayload, orderId: delOrder, source: 'browser_camera' })
      .expect(200);
    expect(scanDel.body.result).toBe('ACCEPTED');
    expect(scanDel.body.scannedCode).toBe('DEL');
    expect(scanDel.body.bin?.number).toBe(3);
  });

  it('flags DESTINATION_MISMATCH and prevents sorting when scanned QR disagrees with active order', async () => {
    const delhiOrder = `ORD-FX-MISMATCH-${Date.now()}`;
    insertOrder(delhiOrder, 'Delhi');

    const res = await request(app)
      .post('/api/warehouse/scan')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({ payload: 'PUNE', orderId: delhiOrder, source: 'browser_camera' })
      .expect(200);

    expect(res.body.result).toBe('REJECTED');
    expect(res.body.verificationStatus).toBe('DESTINATION_MISMATCH');
    expect(res.body.expectedCode).toBe('DEL');
    expect(res.body.scannedCode).toBe('PN');
    expect(res.body.dispatchState).toBe('REJECTED');

    const state = await request(app)
      .get(`/api/operator/labels/verification?orderId=${delhiOrder}`)
      .set('Authorization', `Bearer ${operatorToken}`)
      .expect(200);
    expect(state.body.verification.status).toBe('DESTINATION_MISMATCH');
  });

  it('rejects unreadable QR as SCAN_ERROR and enforces staff auth on verification routes', async () => {
    const ord = `ORD-FX-ERR-${Date.now()}`;
    insertOrder(ord, 'Pune');

    const unauth = await request(app).get('/api/operator/labels/verification');
    expect(unauth.status).toBe(401);

    const custForbidden = await request(app)
      .get('/api/operator/labels/verification')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custForbidden.status).toBe(403);

    const badRes = processScan({ payload: 'NOT_A_VALID_QR', orderId: ord, source: 'browser_camera' }, io);
    expect(badRes.result).toBe('INVALID_FORMAT');
    expect(badRes.verificationStatus).toBe('SCAN_ERROR');

    const verif = queryOne<{ status: string }>('SELECT status FROM destination_verifications WHERE order_id = ?', [ord]);
    expect(verif?.status).toBe('SCAN_ERROR');
  });
});
