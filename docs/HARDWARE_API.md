# ParcelFlow Hardware Integration API Specification

**Revision:** 3.0  
**Target Hardware:** Dual ESP32-WROOM-32 (`conveyor-esp32` with 2 IR Sensors + `arm-esp32` with 7-Servo PCA9685 Arm)  
**Host Controller:** Local Fulfillment Server (Node.js / Express / Socket.io)  
**Authentication Header:** `X-Device-Token`

---

## 1. Physical Architecture & Rig Topology (2 IR Sensors Only)

```
                  +------------------------------------------------------+
                  |             LAPTOP OPERATOR WORKSTATION              |
                  |  - USB Inspection Webcam (@zxing/browser QR Decoder) |
                  |  - ParcelFlow Local Server (Port 3000)               |
                  |  - Authoritative State Machine & Socket.IO Broadcast |
                  +------------+----------------------------+------------+
                               | Wi-Fi HTTP REST            | Wi-Fi HTTP REST
                               v                            v
             +----------------------------------+  +----------------------------------+
             |   ESP32 #1: conveyor-esp32       |  |   ESP32 #2: arm-esp32            |
             |   - L298N Motor Driver           |  |   - PCA9685 16-Ch I2C Driver     |
             |     ENA=GPIO25, IN1=32, IN2=33   |  |     SDA=GPIO21, SCL=GPIO22 (0x40)|
             |   - IR Sensor 1: GPIO 27 (Infeed)|  |   - 4x MG996R (CH0–CH3)          |
             |   - IR Sensor 2: GPIO 26 (Pickup)|  |   - 3x MG90S  (CH4–CH6)          |
             |     (Local ISR Motor Arrest)     |  |   - Bins 1–3 + Disposal Bin 4    |
             +----------------------------------+  +----------------------------------+
```

### Complete 2-Sensor Operational Sequence
1. **Customer Order → Picking/Packing → QR Generation:** Operator packs items and prints unique signed QR (`PF1.<parcelId>.<orderId>.<DEST>.<mac10>`).
2. **Sensor IR1 (`GPIO 27`, Conveyor Infeed / Scan Zone):** Optical break-beam sensor detects parcel entering conveyor. In `stop_and_scan` mode, places conveyor in `HOLD` while laptop USB camera decodes the QR code.
3. **USB Camera QR Verification (`@zxing/browser`):** Decodes QR and verifies HMAC signature, order ID, manifest, destination, and duplicate protection. Confirmed unlabelled/invalid boxes route to Disposal (`Bin 4`).
4. **Sensor IR2 (`GPIO 26`, Robotic Arm Pickup Position):** Optical break-beam sensor directly beneath the robotic arm gripper. **Firmware Requirement:** ESP32 #1 `isrIr2Triggered()` halts the L298N motor immediately (`< 1ms`) without awaiting network round-trip. Backend FIFO-matches the verified `SCANNED` parcel and releases the `SORT_TO_BIN` command to ESP32 #2.
5. **7-Servo PCA9685 Robotic Arm (`arm-esp32`):** Picks parcel from pickup station (`IR2`) and places it into Canonical Bin 1 (`Maharashtra`), Bin 2 (`Pune`), Bin 3 (`Delhi`), or Bin 4 (`Disposal`).

---

## 2. Device Authentication

All hardware endpoints require authentication via HTTP header:

```http
X-Device-Token: <DEVICE_TOKEN>
```

- The server uses `crypto.timingSafeEqual` to prevent side-channel timing attacks.
- Supports dual-slot token rotation via `DEVICE_TOKEN_NEXT`.
- Device routes reject browser user JWTs with `401 Unauthorized`.
- User routes reject device tokens with `401 Unauthorized`.

---

## 3. Hardware API Endpoints

### 3.1 Device Heartbeat
Devices send a heartbeat every 2000 ms to confirm online telemetry. If no heartbeat is received within `HEARTBEAT_TIMEOUT_MS` (default: 6000 ms), the server flags the device `OFFLINE`, engages conveyor `HOLD`, and raises a `DEVICE_OFFLINE` fault.

```http
POST /api/hardware/heartbeat
Content-Type: application/json
X-Device-Token: your-device-token-here

{
  "deviceId": "conveyor-esp32",
  "firmware": "v2.1.0-conveyor-7bin",
  "rssi": -58,
  "state": {
    "conveyor": "RUNNING",
    "ir1": "CLEAR",
    "ir2": "CLEAR",
    "speedPct": 100
  }
}
```
And for the 7-servo robotic arm controller (`arm-esp32`):
```json
{
  "deviceId": "arm-esp32",
  "firmware": "v2.1.0-arm7-pca9685",
  "rssi": -55,
  "state": {
    "arm": "READY",
    "pca9685Online": true,
    "action": "IDLE"
  }
}
```

**Response (200 OK):**
```json
{
  "success": true,
  "timestamp": "2026-10-19 00:54:12"
}
```

---

### 3.2 Infrared Sensor Events
Emitted whenever an optical beam sensor state transitions between `TRIGGERED` and `CLEAR`.

```http
POST /api/hardware/ir-event
Content-Type: application/json
X-Device-Token: your-device-token-here

{
  "deviceId": "conveyor-esp32",
  "sensorId": "IR2",
  "state": "TRIGGERED",
  "seq": 142,
  "ts": 1790760000123
}
```

**Rules:**
- **Debounce:** Trigger pulses within `IR_DEBOUNCE_MS` (default: 250 ms) are ignored.
- **Sequence Tracking:** Stale sequence numbers (`seq <= last_seq`) are discarded to prevent out-of-order execution over unstable Wi-Fi.
- **IR2 FIFO Match:** The server matches IR2 to the oldest parcel in `SCANNED` status. If no matching parcel exists, the server raises `UNEXPECTED_OBJECT` and arrests conveyor motion.

**Response (200 OK):**
```json
{
  "success": true,
  "parcelId": "PF-261019-0001",
  "orderId": "ORD-179001"
}
```

---

### 3.3 Conveyor Desired State Polling
ESP32 conveyor motor controller polls `GET /api/hardware/conveyor/state` (aliased to `/api/hardware/conveyor/desired`) to synchronize motor state:

```http
GET /api/hardware/conveyor/state?deviceId=conveyor-esp32
X-Device-Token: your-device-token-here
```

**Response (200 OK):**
```json
{
  "state": "RUN",
  "speedPct": 100,
  "revision": 14
}
```

Possible `state` values:
- `RUN`: Belt runs at configured motor RPM.
- `HOLD`: Temporary stop for optical scanning or pick-point robotic action.
- `STOP`: Conveyor arrested by Emergency Stop or critical fault.

---

### 3.4 Hardware Command Queue (Robotic Arm)
The robotic arm controller polls for released sort commands:

```http
GET /api/hardware/commands/next?deviceId=arm-esp32
X-Device-Token: your-device-token-here
```

**Response when idle:** `204 No Content`

**Response when command available (200 OK):**
```json
{
  "commandId": "c7d0e1f2-3a4b-5c6d-7e8f-9a0b1c2d3e4f",
  "type": "SORT_TO_BIN",
  "parcelId": "PF-261019-0001",
  "bin": {
    "number": 1,
    "label": "Maharashtra"
  },
  "servoPreset": {
    "base": 35,
    "shoulder": 80,
    "elbow": 110,
    "wrist_pitch": 85,
    "wrist_roll": 90,
    "gripper": 110,
    "aux": 90
  },
  "expiresAt": "2026-10-19T01:15:30.000Z"
}
```

---

### 3.5 Command Acknowledge (ACK)
Device confirms receipt of command before actuation:

```http
POST /api/hardware/commands/c7d0e1f2-3a4b-5c6d-7e8f-9a0b1c2d3e4f/ack
X-Device-Token: your-device-token-here
```

**Response (200 OK):**
```json
{ "success": true }
```

---

### 3.6 Command Complete (DONE)
Robotic arm reports physical placement complete:

```http
POST /api/hardware/commands/c7d0e1f2-3a4b-5c6d-7e8f-9a0b1c2d3e4f/complete
Content-Type: application/json
X-Device-Token: your-device-token-here

{
  "result": "OK",
  "durationMs": 2150
}
```

**Server Actions upon Complete:**
1. Command marked `DONE`.
2. Parcel status transitioned to `SORTED`.
3. Order status transitioned to `SORTED`.
4. Target bin `parcel_count` incremented.
5. Entry appended to `sorting_logs`.
6. Conveyor desired state restored to `RUN`.

---

### 3.7 Command Failure / Stall
If the robotic arm encounters a servo stall or timeout:

```http
POST /api/hardware/commands/c7d0e1f2-3a4b-5c6d-7e8f-9a0b1c2d3e4f/fail
Content-Type: application/json
X-Device-Token: your-device-token-here

{
  "reason": "Servo torque limit exceeded on Axis 2"
}
```

---

## 4. Safety Architecture & Emergency Stop

1. **Physical E-Stop vs Software E-Stop:** Physical mushroom button on mains power is primary safety. Software E-Stop (`POST /api/operator/estop`) cancels active commands and commands conveyor `STOP`.
2. **Reset Protocol:** E-Stop can ONLY be cleared with explicit operator confirmation (`POST /api/operator/estop/reset`). Clearing puts conveyor into `HOLD` status; operator must deliberately press **Start** to resume movement.
3. **Local Halt Guarantee:** Firmware MUST bind IR2 interrupt directly to L298N motor enable pin LOW to avoid latency-induced overrun.

### 3.8 Operator Pipeline Progress Checklist
Authenticated staff (`requireStaff`) can query the live 2-sensor 8-step lifecycle report (`ParcelProgressReport`):
```http
GET /api/operator/pipeline/progress?orderId=ORD-10101
Authorization: Bearer <JWT>
```
Returns `ORDER_CONFIRMED`, `PICKING_PACKING`, `QR_GENERATED`, `IR1_DETECTED`, `QR_VERIFIED`, `IR2_DETECTED`, `ROBOT_SORTING`, and `BIN_PLACED` step statuses and timestamps.
