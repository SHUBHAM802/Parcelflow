import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOrderQrPayload,
  parseQrPayload,
  resolveDestinationBin,
  getServoAngleForBin,
  createInitialChecklist,
  applyChecklistEvent
} from './sortingPipeline';

test('buildOrderQrPayload produces canonical QR string and parseQrPayload decodes it', () => {
  const payload = buildOrderQrPayload({
    orderId: 'ORD-10501',
    itemName: '12V 1A SMPS',
    destinationCity: 'Pune',
    binLabel: 'BOX A'
  });

  assert.equal(payload, 'PF|ORD-10501|12V 1A SMPS|Pune|BOX A');

  const parsed = parseQrPayload(payload);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.isEmptyOrMissing, false);
  assert.equal(parsed.orderId, 'ORD-10501');
  assert.equal(parsed.itemName, '12V 1A SMPS');
  assert.equal(parsed.destinationCity, 'Pune');
  assert.equal(parsed.binLabel, 'BOX A');
});

test('parseQrPayload detects empty or missing QR boxes as trash', () => {
  for (const input of ['', '   ', null, undefined, 'NO_QR', 'EMPTY', 'empty_box']) {
    const res = parseQrPayload(input);
    assert.equal(res.valid, false);
    assert.equal(res.isEmptyOrMissing, true);
    assert.equal(res.binLabel, 'BOX D');
    assert.equal(res.reason, 'NO_QR_CODE');
  }
});

test('parseQrPayload supports JSON QR payloads and direct order IDs', () => {
  const jsonRes = parseQrPayload('{"orderId":"ORD-10242","city":"Mumbai","item":"12V 1A SMPS"}');
  assert.equal(jsonRes.valid, true);
  assert.equal(jsonRes.orderId, 'ORD-10242');
  assert.equal(jsonRes.binLabel, 'BOX B');

  const idRes = parseQrPayload('ord-10243');
  assert.equal(idRes.valid, true);
  assert.equal(idRes.orderId, 'ORD-10243');
});

test('resolveDestinationBin and servo angles map cities correctly', () => {
  assert.equal(resolveDestinationBin('Pune'), 'BOX A');
  assert.equal(resolveDestinationBin('Maharashtra'), 'BOX B');
  assert.equal(resolveDestinationBin('Mumbai'), 'BOX B');
  assert.equal(resolveDestinationBin('Delhi'), 'BOX C');
  assert.equal(resolveDestinationBin('Disposal (Dustbin)'), 'BOX D');
  assert.equal(getServoAngleForBin('BOX A'), 30);
  assert.equal(getServoAngleForBin('BOX D'), 165);
});

test('hardware checklist progresses through IR1 -> QR -> IR3 -> Robo Sort', () => {
  let state = createInitialChecklist('ORD-10501', 'PF|ORD-10501|12V 1A SMPS|Pune|BOX A');
  assert.equal(state.ir1_detected, false);

  state = applyChecklistEvent(state, { type: 'IR1_DETECTED', timestamp: '2026-11-29 10:00:00' });
  assert.equal(state.ir1_detected, true);
  assert.equal(state.qr_verified, false);

  state = applyChecklistEvent(state, {
    type: 'QR_VERIFIED',
    qrText: 'PF|ORD-10501|12V 1A SMPS|Pune|BOX A',
    timestamp: '2026-11-29 10:00:02'
  });
  assert.equal(state.camera_scanned, true);
  assert.equal(state.qr_verified, true);
  assert.equal(state.is_trashed, false);

  state = applyChecklistEvent(state, { type: 'IR3_DETECTED', timestamp: '2026-11-29 10:00:04' });
  assert.equal(state.ir3_detected, true);

  state = applyChecklistEvent(state, { type: 'ROBO_SORTED', timestamp: '2026-11-29 10:00:06' });
  assert.equal(state.robo_sorted, true);
});
