# ParcelFlow — Hardware Interface Specification (`HARDWARE_INTERFACE.md`)

This document defines the complete **communication protocols, HTTP/MQTT/Socket.IO payload schemas, QR payload specification, GPIO/PCA9685 pinouts, and Robotic Arm Pick-and-Place command sequence** for integrating physical **ESP32**, **ESP32-CAM**, **IR Sensors**, **Conveyor Motor Relay**, and **4-Axis PCA9685 Robotic Arm** hardware with the ParcelFlow backend.

---

## 1. Transport Architecture & Connectivity

The ParcelFlow backend (`server.ts` + `src/server/routes.ts` + `src/server/hardware-simulator/index.ts`) natively exposes two interfaces on port **`3000`** (or HTTPS port `443` in cloud deployment):

1. **HTTP REST API (`/api/hardware/*`)** — Primary interface for ESP32 / ESP32-CAM microcontrollers using lightweight `HTTPClient` requests.
2. **Socket.IO v4 (`/socket.io`)** — Bidirectional real-time WebSocket/polling channel used by the Operator/Customer/Admin dashboards and optional WebSocket-capable edge gateways.

> **MQTT Bridge Note**: If your deployment uses an MQTT broker (e.g., Mosquitto / EMQX) between field ESP32 nodes and ParcelFlow, Section 4 defines the **canonical MQTT topics** whose JSON payloads map 1:1 to the REST endpoints and Socket.IO events documented below.

### 1.1 Base URLs & Authentication

| Environment | HTTP REST Base URL | Socket.IO Endpoint |
|---|---|---|
| Local / Warehouse LAN | `http://<SERVER_LAN_IP>:3000/api` | `ws://<SERVER_LAN_IP>:3000/socket.io/?EIO=4&transport=websocket` |
| Hosted / Cloud Run | `https://<APP_HOST>/api` | `wss://<APP_HOST>/socket.io/?EIO=4&transport=websocket` |

Every hardware HTTP request **must** include the device authentication header checked by `requireStaffOrDevice`:

```http
Content-Type: application/json
x-device-token: parcelflow-esp32-dev-token
```

- Configurable on the server via environment variable `DEVICE_TOKEN` (defaults to `parcelflow-esp32-dev-token` if unset).
- Unauthorized requests return `401 Unauthorized` with `{ "error": "Unauthorized device or staff session required" }`.

---

## 2. QR Code Payload & Bin Mapping Specification

### 2.1 Canonical QR String Format
When a customer places an order, the server automatically generates and stores `qr_code_data` in `order_hardware_state`:

```text
PF|<ORDER_ID>|<ITEM_NAME>|<DESTINATION_CITY>|<BIN_LABEL>
```

**Example (`12V 1A SMPS` ordered to `Pune`)**:
```text
PF|ORD-10401|12V 1A SMPS|Pune|BOX A
```

### 2.2 Accepted Camera QR Formats (`parseQrPayload`)
The backend parser (`src/shared/lib/sortingPipeline.ts`) accepts:

1. **Pipe-Delimited Canonical**: `PF|ORD-10401|12V 1A SMPS|Pune|BOX A` (pipe characters inside fields are sanitized to `-`).
2. **JSON Object**:
   ```json
   {
     "orderId": "ORD-10401",
     "itemName": "12V 1A SMPS",
     "city": "Pune",
     "bin": "BOX A"
   }
   ```
3. **Bare Order ID**: `ORD-10401` (case-insensitive `ORD-\d+`).
4. **Empty / Missing QR (Trash Triggers)**: `""`, `null`, `"NO_QR"`, `"EMPTY"`, `"EMPTY_BOX"`, `"NONE"`, `"NULL"`, `"TRASH"` (case-insensitive).

### 2.3 Destination Bin & Base Servo Deflection Table

| Destination City Match | Target Bin | Base Servo Angle (`CH 0`) | Conveyor Zone / Purpose |
|---|---|---|---|
| `Pune` | `BOX A` | `30°` | Primary Local Hub |
| `Maharashtra`, `Mumbai`, `Nagpur`, `Nashik` | `BOX B` | `75°` | State Regional Hub |
| `Delhi`, `New Delhi` (or default fallback) | `BOX C` | `120°` | National Hub |
| `Disposal`, `Dustbin`, `Trash`, `Empty`, or `NO_QR` | `BOX D` | `165°` | **Empty / No-QR Trash Bin** |

---

## 3. Recommended Hardware Pinout (ESP32 + PCA9685 + ESP32-CAM)

| Subsystem | Pin / Bus | Mode | Active Logic / Rating |
|---|---|---|---|
| **IR Sensor 1 (Infeed Gate)** | `GPIO 34` | `INPUT` (input-only pin, external 10k pull-up) | `LOW` (`0`) = Box enters conveyor |
| **IR Sensor 3 (Pick Zone)** | `GPIO 35` | `INPUT` (input-only pin, external 10k pull-up) | `LOW` (`0`) = Box reached Robo Arm pickup spot |
| **Conveyor Motor Relay** | `GPIO 25` | `OUTPUT` | `HIGH` = Belt Running, `LOW` = Belt Stopped |
| **Emergency Stop (E-STOP)** | `GPIO 33` | `INPUT_PULLUP` | `LOW` = Hardware E-STOP pressed (cut belt + hold servos) |
| **PCA9685 PWM Driver (I2C)** | `SDA = GPIO 21`, `SCL = GPIO 22` | `I2C` (`0x40`, 50 Hz) | Powered by external 5V–6V 5A BEC/SMPS (shared GND) |
| — Base Rotation Servo | `PCA9685 CH 0` | `PWM` (`500–2500 µs`) | `30°` (`BOX A`), `75°` (`BOX B`), `120°` (`BOX C`), `165°` (`BOX D`), Home `90°` |
| — Shoulder Servo | `PCA9685 CH 1` | `PWM` | Home `90°`, Pick Reach `45°`, Carry Lift `110°` |
| — Elbow Servo | `PCA9685 CH 2` | `PWM` | Home `90°`, Pick Reach `130°`, Bin Place `115°` |
| — Gripper Claw Servo | `PCA9685 CH 3` | `PWM` | Open `20°`, Closed/Grip `85°` |
| **ESP32-CAM UART Bridge** | `RX2 = GPIO 16`, `TX2 = GPIO 17` | `Serial2` (`115200 bps`) | Sends newline-terminated QR payload or `NO_QR` |
| **Status Indicator LED** | `GPIO 2` | `OUTPUT` | Solid = Online, Fast Blink = Error / Trash Alert |

---

## 4. ESP32 Sensor Payloads (HTTP REST & MQTT Mirror)

### 4.1 Device Heartbeat & Command Polling

- **HTTP Endpoint**: `POST /api/hardware/heartbeat`
- **MQTT Mirror Topic (Publish)**: `parcelflow/bay01/telemetry/heartbeat` (recommended interval: `2000 ms`)

**Uplink Payload (ESP32 → Server)**:
```json
{
  "rssi": -54,
  "ip": "192.168.1.45",
  "firmwareVersion": "v2.4.1"
}
```

**Downlink Response (`200 OK`, Server → ESP32)** / **MQTT Sub Topic**: `parcelflow/bay01/commands/machine`:
```json
{
  "ok": true,
  "serverTime": "2026-11-29T17:30:00.000Z",
  "rssi": -54,
  "ip": "192.168.1.45",
  "firmwareVersion": "v2.4.1",
  "conveyor": "RUNNING",
  "pendingCommand": {
    "command": "SORT_TO_BIN",
    "orderId": "ORD-10401",
    "targetBin": "BOX A",
    "servoAngle": 30,
    "updatedAt": "2026-11-29 17:30:00"
  }
}
```

| Field | Values | ESP32 Action |
|---|---|---|
| `conveyor` | `"RUNNING"` \| `"PAUSED"` \| `"STOPPED"` \| `"EMERGENCY_STOPPED"` | Drive `GPIO 25` `HIGH` only when `"RUNNING"` (unless paused locally for IR3 pickup). |
| `pendingCommand.command` | `"WAIT"` \| `"SORT_TO_BIN"` \| `"ROUTE_TO_TRASH"` | Cached target bin & `servoAngle` used when IR Sensor 3 triggers. |

---

### 4.2 Pull Active Orders Queue (Optional Local QR Cache)

- **HTTP Endpoint**: `GET /api/hardware/orders/active`
- **MQTT Mirror Topic**: `parcelflow/bay01/orders/active`

**Response (`200 OK`)**:
```json
{
  "trashCount": 1,
  "orders": [
    {
      "id": "ORD-10401",
      "destination_city": "Pune",
      "status": "CONFIRMED",
      "assigned_bin": "BOX A",
      "created_at": "2026-11-29 17:19:06",
      "item_name": "12V 1A SMPS",
      "servo_angle": 30,
      "qr_code_data": "PF|ORD-10401|12V 1A SMPS|Pune|BOX A",
      "hardware": {
        "order_id": "ORD-10401",
        "qr_code_data": "PF|ORD-10401|12V 1A SMPS|Pune|BOX A",
        "ir1_detected": 0,
        "ir1_at": null,
        "camera_scanned": 0,
        "qr_verified": 0,
        "scanned_qr_text": null,
        "camera_at": null,
        "ir3_detected": 0,
        "ir3_at": null,
        "robo_sorted": 0,
        "robo_at": null,
        "is_trashed": 0
      }
    }
  ]
}
```

---

### 4.3 IR Sensor 1 — Infeed Gate Detection

Triggered when the box crosses **IR Sensor 1** at the start of the conveyor belt.

- **HTTP Endpoint**: `POST /api/hardware/ir1`
- **MQTT Mirror Topic (Publish)**: `parcelflow/bay01/sensors/ir1`

**Uplink Payload (ESP32 → Server)**:
```json
{
  "detected": true,
  "orderId": "ORD-10401"
}
```
- `orderId` *(optional string)*: If omitted, the server binds to `machineState.activeOrderId` or the newest active order (`ON_CONVEYOR`, `DETECTED`, `PACKED`, `PICKING`, `CONFIRMED`).
- Sending `{ "detected": false }` resets `ir1Sensor` to `"IDLE"`.

**Response (`200 OK`)**:
```json
{
  "success": true,
  "orderId": "ORD-10401",
  "assignedBin": "BOX A",
  "hardware": {
    "order_id": "ORD-10401",
    "qr_code_data": "PF|ORD-10401|12V 1A SMPS|Pune|BOX A",
    "ir1_detected": 1,
    "ir1_at": "2026-11-29 17:22:09",
    "camera_scanned": 0,
    "qr_verified": 0,
    "ir3_detected": 0,
    "robo_sorted": 0,
    "is_trashed": 0
  },
  "machineState": {
    "ir1Sensor": "ACTIVE",
    "cameraStatus": "SCANNING",
    "activeOrderId": "ORD-10401",
    "activeOrderBin": "BOX A"
  }
}
```

**Side Effects on Server & Dashboard**:
1. Transitions order status to `ON_CONVEYOR` and logs `"IR Sensor 1 detected box: Order dispatched to conveyor & patched"`.
2. Ticks **Checklist Step 1 (`IR Sensor 1 Detected`)** in Operator Picking Screen.
3. Emits Socket.IO events: `sensor:triggered`, `hardware:ir1_detected`, `hardware:pipeline_updated`, `machine:status`.

---

### 4.4 Camera / QR Scanner Detection (Valid QR vs. Empty/No-QR Trash)

Triggered when the parcel passes beneath **ESP32-CAM** / QR Scanner. If no QR code is detected within the camera capture window after IR1, the ESP32 must send `"NO_QR"` (or `""`).

- **HTTP Endpoint**: `POST /api/hardware/camera/scan`
- **MQTT Mirror Topic (Publish)**: `parcelflow/bay01/sensors/camera/qr`

#### Case A: Valid QR Code Detected
**Uplink Payload**:
```json
{
  "qrData": "PF|ORD-10401|12V 1A SMPS|Pune|BOX A",
  "orderId": "ORD-10401"
}
```
*(Note: `orderId` is optional; if passed, the server validates that the scanned QR matches the expected order ID and returns `400` on mismatch.)*

**Response (`200 OK`)**:
```json
{
  "success": true,
  "trashed": false,
  "verified": true,
  "orderId": "ORD-10401",
  "qrData": "PF|ORD-10401|12V 1A SMPS|Pune|BOX A",
  "destinationCity": "Pune",
  "assignedBin": "BOX A",
  "servoAngle": 30,
  "hardware": {
    "order_id": "ORD-10401",
    "ir1_detected": 1,
    "camera_scanned": 1,
    "qr_verified": 1,
    "scanned_qr_text": "PF|ORD-10401|12V 1A SMPS|Pune|BOX A",
    "camera_at": "2026-11-29 17:22:11",
    "is_trashed": 0
  }
}
```

**Side Effects**:
- Transitions order to `DETECTED`.
- Sets `pendingCommand` to `{ "command": "SORT_TO_BIN", "orderId": "ORD-10401", "targetBin": "BOX A", "servoAngle": 30 }`.
- Displays verified QR code with **`QR Code Perfect`** badge in the Operator Side QR Verification panel and ticks **Checklist Step 2**.

#### Case B: Empty Box / No QR Code Detected (Trash Branch)
**Uplink Payload**:
```json
{
  "qrData": "NO_QR"
}
```
*(Accepted aliases: `""`, `"EMPTY"`, `"EMPTY_BOX"`, `"NONE"`, `"NULL"`, `"TRASH"`.)*

**Response (`200 OK`)**:
```json
{
  "success": true,
  "trashed": true,
  "orderId": "ORD-10401",
  "assignedBin": "BOX D",
  "servoAngle": 165,
  "trashCount": 2,
  "message": "No QR Code on parcel (ORD-10401)! Counted as Trash Product, routed to BOX D (Disposal) & Cancelled."
}
```

**Side Effects**:
- Inserts a row in `trash_logs` (`reason: "NO_QR_CODE"`, `assigned_bin: "BOX D"`).
- Increments `trashCount` and cancels any linked order (`status = "CANCELLED"`).
- Creates a `warning` alert (`SORT_FAILED`) and sets `pendingCommand` to `{ "command": "ROUTE_TO_TRASH", "targetBin": "BOX D", "servoAngle": 165 }`.
- Displays **`No QR — Trash`** alert on Operator Picking Screen.

#### Case C: Unrecognized / Malformed QR (`400 Bad Request`)
```json
{
  "success": false,
  "trashed": false,
  "error": "Unrecognized QR format: \"XYZ123\". Expected PF|<ORDER_ID>|<ITEM>|<CITY>|<BIN> or Order ID."
}
```

---

### 4.5 IR Sensor 3 — Pick Zone Arrival Trigger

Triggered when the box reaches **IR Sensor 3** directly beside the Robotic Arm pickup spot.

- **HTTP Endpoint**: `POST /api/hardware/ir3`
- **MQTT Mirror Topic (Publish)**: `parcelflow/bay01/sensors/ir3`

**Uplink Payload (Physical ESP32)**:
```json
{
  "orderId": "ORD-10401",
  "detected": true,
  "autoSort": false
}
```
> **CRITICAL**: Physical hardware must pass `"autoSort": false` so the server waits for the real Robo Arm kinematic motion and receives final confirmation via `POST /api/hardware/robot/sort`. (The dashboard simulation button uses `"autoSort": true`.)

**Response (`200 OK`)**:
```json
{
  "success": true,
  "ir3Detected": true,
  "orderId": "ORD-10401",
  "assignedBin": "BOX A",
  "servoAngle": 30,
  "command": {
    "command": "SORT_TO_BIN",
    "orderId": "ORD-10401",
    "targetBin": "BOX A",
    "servoAngle": 30,
    "updatedAt": "2026-11-29 17:22:15"
  }
}
```

**Side Effects**:
- Sets `ir3_detected = 1`, transitions order to `SORTING`, sets `machineState.robot = "BUSY"`, and ticks **Checklist Step 3 (`IR Sensor 3 Scanned`)**.
- Emits `hardware:ir3_detected`, `robot:action` (`action: "PICKING"`), `hardware:pipeline_updated`, and `machine:status`.

---

## 5. Socket.IO Event Reference

### 5.1 Server → Client / Gateway Broadcasts

| Event Name | Trigger | Payload Schema |
|---|---|---|
| `order:created` | Customer places order | `{ orderId, totalAmount, destinationCity, assignedBin, primaryItemName, qrCodeData, timestamp }` |
| `order:status_changed` / `order:status:changed` | Any order status change | `{ orderId, status, note, timestamp }` |
| `sensor:triggered` | IR1 or IR3 fires | `{ sensor: "IR1" \| "IR3", orderId, timestamp }` |
| `hardware:ir1_detected` | IR1 confirmed | `{ orderId, city, assignedBin, qrCodeData, timestamp }` |
| `hardware:qr_verified` | Valid QR verified | `{ orderId, qrData, itemName, destinationCity, assignedBin, servoAngle, timestamp }` |
| `hardware:trash_detected` | Empty/No-QR box logged | `{ id, orderId, reason: "NO_QR_CODE", assignedBin: "BOX D", trashCount, timestamp }` |
| `camera:frame` | Camera scan frame processed | `{ orderId, timestamp, destinationCity, dimensions, barcode, verified }` |
| `hardware:ir3_detected` | IR3 pickup zone reached | `{ orderId, assignedBin, servoAngle, timestamp }` |
| `robot:action` | Arm motion phase | `{ orderId, action: "PICKING" \| "MOVING" \| "PLACING" \| "DONE" \| "SORT_COMPLETE", targetBin, servoAngle?, log? }` |
| `sorting:completed` | Sort logged to DB | `{ orderId, bin, result: "SUCCESS" \| "FAILED", durationMs }` |
| `hardware:pipeline_updated` | Checklist state updated | `{ orderId, hardware, trashCount? }` |
| `machine:status` | Every 2s + state changes | Full `MachineState` JSON (see Section 5.2) |
| `alert:created` | Trash / Wi-Fi / Sensor / Robot fault | `{ id, type, severity: "info" \| "warning" \| "critical", message, created_at }` |

### 5.2 `MachineState` Object (`GET /api/hardware/state` & `machine:status`)

```json
{
  "esp32": "ONLINE",
  "wifi": "CONNECTED",
  "sensor": "IDLE",
  "ir1Sensor": "IDLE",
  "ir3Sensor": "IDLE",
  "cameraStatus": "VERIFIED",
  "lastScannedQr": "PF|ORD-10401|12V 1A SMPS|Pune|BOX A",
  "lastScannedOrderId": "ORD-10401",
  "trashCount": 0,
  "pendingCommand": {
    "command": "SORT_TO_BIN",
    "orderId": "ORD-10401",
    "targetBin": "BOX A",
    "servoAngle": 30,
    "updatedAt": "2026-11-29 17:22:15"
  },
  "conveyor": "RUNNING",
  "robot": "READY",
  "motorRpm": 120,
  "activeOrderId": "ORD-10401",
  "activeOrderCity": "Pune",
  "activeOrderBin": "BOX A",
  "cameraFps": 30,
  "cameraResolution": "1920x1080 60Hz"
}
```

### 5.3 Client → Server Control Events (`server.ts`)

| Event Name | Payload | Effect |
|---|---|---|
| `conveyor:start` | *(none)* | Sets `conveyor = "RUNNING"`, `motorRpm = 120` |
| `conveyor:pause` | *(none)* | Sets `conveyor = "PAUSED"`, `motorRpm = 0` |
| `conveyor:stop` | *(none)* | Sets `conveyor = "STOPPED"`, `motorRpm = 0` |
| `conveyor:emergency_stop` | *(none)* | Sets `conveyor = "EMERGENCY_STOPPED"`, `robot = "FAULT"`, `motorRpm = 0`, logs critical alert |
| `debug:simulate_fault` | `{ "target": "wifi" \| "sensor" \| "robot" \| "clear" }` | Injects or clears simulated hardware fault |

---

## 6. Robotic Arm Integration & Command Sequence

### 6.1 Command State Machine

```text
  [HOME / WAIT]
        │
        ▼  (POST /api/hardware/ir3 -> command: "SORT_TO_BIN" | "ROUTE_TO_TRASH")
  1. HALT BELT       -> GPIO 25 = LOW (stabilize parcel at Pick Zone)
  2. PICKING         -> CH3 Gripper Open (20°) -> CH1 Shoulder (45°) + CH2 Elbow (130°)
  3. GRIP            -> CH3 Gripper Close (85°) + 250ms settle
  4. LIFT            -> CH1 Shoulder (110°), CH2 Elbow (95°)
  5. MOVING (SWING)  -> CH0 Base Rotate smoothly to servoAngle:
                          - BOX A (Pune)         ->  30°
                          - BOX B (Maharashtra)  ->  75°
                          - BOX C (Delhi)        -> 120°
                          - BOX D (No-QR Trash)  -> 165°
  6. PLACING         -> CH1 Shoulder (65°) + CH2 Elbow (115°) -> CH3 Gripper Open (20°)
  7. RETURN HOME     -> CH1 (90°), CH2 (90°), CH0 (90°), CH3 (20°)
  8. REPORT RESULT   -> POST /api/hardware/robot/sort
  9. RESUME BELT     -> If heartbeat.conveyor == "RUNNING", GPIO 25 = HIGH
```

### 6.2 Robotic Arm Sort Completion API

Once step 7 (`RETURN HOME`) finishes, the ESP32 reports completion to the server:

- **HTTP Endpoint**: `POST /api/hardware/robot/sort`
- **MQTT Mirror Topic (Publish)**: `parcelflow/bay01/robot/sort_result`

**Uplink Payload (ESP32 → Server)**:
```json
{
  "orderId": "ORD-10401",
  "bin": "BOX A",
  "result": "SUCCESS"
}
```
*(If a mechanical stall or gripper failure occurs, send `"result": "FAILED"` so the server logs a `FAILED` record in `sorting_logs` and avoids marking the parcel sorted.)*

**Response (`200 OK` on `SUCCESS`)**:
```json
{
  "success": true,
  "orderId": "ORD-10401",
  "assignedBin": "BOX A",
  "servoAngle": 30,
  "durationMs": 1420,
  "hardware": {
    "order_id": "ORD-10401",
    "ir1_detected": 1,
    "qr_verified": 1,
    "ir3_detected": 1,
    "robo_sorted": 1,
    "robo_at": "2026-11-29 17:22:18"
  }
}
```

**Server State Updates on `SUCCESS`**:
1. Sets `robo_sorted = 1` in `order_hardware_state` and ticks **Checklist Step 4 (`Robo Arm Pick & Place Sort`)**.
2. Inserts a `SUCCESS` entry in `sorting_logs`.
3. Unless the box was cancelled as Trash (`BOX D`), transitions the order `SORTING` → `SORTED` → `DISPATCHED`.
4. Resets `machineState.robot = "READY"`, `activeOrderId = null`, and `pendingCommand = { command: "WAIT", orderId: null, targetBin: null, servoAngle: 0 }`.

---

## 7. Complete End-to-End Sequence Diagram

```text
Customer UI        ParcelFlow Server         Operator UI         ESP32 + Belt       ESP32-CAM       PCA9685 Arm
    │                      │                      │                   │                 │                │
    │── Place Order ──────▶│                      │                   │                 │                │
    │                      │── order:created ────▶│ (Shows QR Card)   │                 │                │
    │                      │                      │                   │                 │                │
    │                      │◀─ POST /hardware/ir1 ────────────────────│ (IR1 = LOW)     │                │
    │                      │── ir1_detected ─────▶│ [✓ Step 1: IR1]   │                 │                │
    │                      │                      │                   │                 │                │
    │                      │                      │                   │◀─ UART QR/NO_QR─│ (Scans Box)    │
    │                      │◀─ POST /hardware/camera/scan ────────────│                 │                │
    │                      │   [Valid QR]         │                   │                 │                │
    │                      │── qr_verified ──────▶│ [✓ Step 2: SideQR]│                 │                │
    │                      │── {targetBin,angle} ────────────────────▶│                 │                │
    │                      │                      │                   │                 │                │
    │                      │   [OR Empty / NO_QR] │                   │                 │                │
    │                      │── trash_detected ───▶│ [✗ Trash +1 BOX D]│                 │                │
    │                      │── {BOX D, 165°} ────────────────────────▶│                 │                │
    │                      │                      │                   │                 │                │
    │                      │◀─ POST /hardware/ir3 (autoSort:false) ───│ (IR3 = LOW)     │                │
    │                      │── ir3_detected ─────▶│ [✓ Step 3: IR3]   │ (Belt PAUSE)    │                │
    │                      │── {SORT_TO_BIN,angle}───────────────────▶│                 │                │
    │                      │                      │                   │── PWM Sequence ─────────────────▶│
    │                      │                      │                   │                 │     (Pick & Drop)
    │                      │◀─ POST /hardware/robot/sort ─────────────│◀─ Pose Done ─────────────────────│
    │                      │── sorting:completed ▶│ [✓ Step 4: Sorted]│ (Belt RESUME)   │                │
```

---

## 8. Safety, Debounce & Error Recovery Rules

1. **Sensor Debouncing**: Apply a **`300 ms`** rising/falling debounce and **`2000 ms` lockout cooldown** on `GPIO 34` (IR1) and `GPIO 35` (IR3) so box edges or jitter do not trigger duplicate HTTP requests.
2. **Smooth Servo Ramping**: Interpolate PCA9685 servo angles in `2°` increments every `15–20 ms` to avoid current spikes and dropped parcels.
3. **E-STOP Watchdog**: Poll `GPIO 33` on every main loop iteration (`< 10 ms`); if `LOW`, immediately drive `GPIO 25 = LOW` and stop PWM updates.
4. **Non-Blocking Heartbeat**: Run `POST /api/hardware/heartbeat` every `2000 ms` outside blocking servo moves or via FreeRTOS Task on Core 0 while motion runs on Core 1.
5. **Conveyor State Respect**: Only run the belt (`GPIO 25 = HIGH`) when `heartbeat.conveyor == "RUNNING"` and no local IR3 pick cycle is in progress.
