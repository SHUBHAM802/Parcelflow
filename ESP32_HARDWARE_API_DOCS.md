# ParcelFlow — ESP32 & Robo Arm Pick-and-Place Hardware API Documentation

This specification defines every **Input, Output, HTTP REST Endpoint, Socket.IO Event, QR Payload Format, GPIO Pinout, and State Machine Rule** required to write ESP32 / ESP32-CAM firmware that integrates directly with the ParcelFlow Smart Warehouse Platform.

---

## 1. End-to-End System Flow

1. **Order Placement (Customer Portal)**:
   - Customer orders an item (e.g., `12V 1A SMPS`) with a shipping address (`Pune`, `Maharashtra`/`Mumbai`, `Delhi`, etc.).
   - Backend automatically maps the city to a sorting bin (`BOX A`, `BOX B`, `BOX C`, or `BOX D`), generates a unique QR code payload, and emits `order:created` via Socket.IO.
2. **Picking & QR Generation (Operator Portal → Picking Screen)**:
   - Operator sees the order immediately on the Picking Screen along with its **scannable QR Code** (`PF|<ORDER_ID>|<ITEM>|<CITY>|<BIN>`).
   - Operator picks the item, attaches the printed QR label onto the box, and places the box onto the conveyor belt.
3. **IR Sensor 1 — Infeed Detection (Hardware → Server)**:
   - When the box crosses **IR Sensor 1**, ESP32 sends `POST /api/hardware/ir1`.
   - Dashboard ticks **Step 1: IR Sensor 1 Detected (Order Dispatched & Patched)** and sets camera state to `SCANNING`.
4. **Camera QR Code Verification (ESP32-CAM / Scanner → Server)**:
   - Camera reads the QR code on the box and sends `POST /api/hardware/camera/scan`.
   - **Case A — Valid QR Code**:
     - Backend verifies the order ID, sets `qr_verified = 1`, ticks **Step 2: QR Code Perfect**, displays the **Verified QR Code** on the side of the Operator Picking Screen, and returns `command: "SORT_TO_BIN"` with `targetBin` & `servoAngle`.
   - **Case B — Empty Box / No QR Code (`""` or `"NO_QR"` or `"EMPTY"`)**:
     - Backend logs a Trash event in `trash_logs`, increments `trashCount`, cancels any linked box record (`CANCELLED`), triggers a warning alert, and returns `command: "ROUTE_TO_TRASH"`, `targetBin: "BOX D"`, `servoAngle: 165`.
5. **IR Sensor 3 — Robo Pick Zone Detection (Hardware → Server)**:
   - When the box reaches **IR Sensor 3** (in front of the Robo Arm), ESP32 sends `POST /api/hardware/ir3` (with `"autoSort": false` when the physical ESP32 executes the arm motion itself).
   - Dashboard ticks **Step 3: IR Sensor 3 Scanned (Order Dispatched to Pick Zone)** and commands the Robo Arm.
6. **Robo Arm Pick & Place Execution (ESP32 → Server Confirmation)**:
   - ESP32 actuates the Robo Arm servos (Base, Shoulder, Elbow, Gripper) to pick up the parcel and drop it into `targetBin` (`servoAngle`).
   - Once placed, ESP32 sends `POST /api/hardware/robot/sort`.
   - Backend transitions the order to `SORTED` → `DISPATCHED`, logs sorting duration, and ticks **Step 4: Robo Arm Pick & Place Complete**.

---

## 2. Authentication & Base Configuration

- **Base URL**:
  - Local Dev / LAN: `http://<SERVER_IP>:3000/api`
  - Cloud / Hosted: `https://<YOUR_APP_HOST>/api`
- **Required Headers for Every ESP32 Request**:
  ```http
  Content-Type: application/json
  x-device-token: parcelflow-esp32-dev-token
  ```
  *(Set `DEVICE_TOKEN` in server environment variables `.env` to override the default `parcelflow-esp32-dev-token`.)*

---

## 3. QR Code Payload Specification

### Canonical Format (Pipe-Delimited)
```text
PF|<ORDER_ID>|<ITEM_NAME>|<DESTINATION_CITY>|<BIN_LABEL>
```
**Example**:
```text
PF|ORD-10401|12V 1A SMPS|Pune|BOX A
```

### Also Accepted by Server Parser
- **JSON**: `{"orderId":"ORD-10401","itemName":"12V 1A SMPS","city":"Pune","bin":"BOX A"}`
- **Order ID Only**: `ORD-10401`
- **Empty / Trash Markers**: `""`, `"NO_QR"`, `"EMPTY"`, `"EMPTY_BOX"`, `"NONE"`, `"NULL"`

### Destination Bin & Robo Arm Servo Angle Mapping

| Destination City | Target Bin | Base Servo Angle | Notes |
|---|---|---|---|
| `Pune` | `BOX A` | `30°` | Primary Local Hub |
| `Maharashtra` / `Mumbai` | `BOX B` | `75°` | State Hub |
| `Delhi` | `BOX C` | `120°` | National Hub |
| `Disposal (Dustbin)` / `NO_QR` / `EMPTY` | `BOX D` | `165°` | Trash / Empty Box Disposal |

---

## 4. Recommended ESP32 Hardware Pinout

| Hardware Component | ESP32 Pin / Interface | Direction | Signal Logic |
|---|---|---|---|
| **IR Sensor 1 (Infeed)** | `GPIO 34` (Input Only) | `INPUT` | `LOW` (0) = Object Detected (Active-Low IR module) |
| **IR Sensor 3 (Pick Zone)** | `GPIO 35` (Input Only) | `INPUT` | `LOW` (0) = Object Detected at Robo Arm |
| **Conveyor Belt Relay / Motor Enable** | `GPIO 25` | `OUTPUT` | `HIGH` = Belt Running, `LOW` = Belt Stopped |
| **Emergency Stop Button** | `GPIO 33` | `INPUT_PULLUP` | `LOW` = E-STOP Active (halt conveyor & servos) |
| **PCA9685 16-Ch Servo Driver (I2C)** | `SDA = GPIO 21`, `SCL = GPIO 22` | `I2C` | Addr `0x40`, 50Hz PWM |
| — Servo Ch 0 (Arm Base Rotation) | PCA9685 `CH 0` | `PWM` | `30°` (BOX A), `75°` (BOX B), `120°` (BOX C), `165°` (BOX D) |
| — Servo Ch 1 (Shoulder) | PCA9685 `CH 1` | `PWM` | Home `90°`, Pick `45°`, Lift `110°` |
| — Servo Ch 2 (Elbow) | PCA9685 `CH 2` | `PWM` | Home `90°`, Pick `130°`, Place `115°` |
| — Servo Ch 3 (Gripper Claw) | PCA9685 `CH 3` | `PWM` | Open `20°`, Close/Grip `85°` |
| **ESP32-CAM QR Link (UART2)** | `RX2 = GPIO 16`, `TX2 = GPIO 17` | `Serial2` | Baud `115200` (receives decoded QR string or `"NO_QR"`) |
| **Status LED (Wi-Fi / Verified)** | `GPIO 2` | `OUTPUT` | Solid = Online, Blink = Scanning |

---

## 5. HTTP REST API Endpoints (ESP32 ↔ Server)

### 5.1 Heartbeat & Poll Pending Commands
`POST /api/hardware/heartbeat`
- **Request Body**:
  ```json
  {
    "rssi": -54,
    "ip": "192.168.1.45",
    "firmwareVersion": "v2.4.1"
  }
  ```
- **Response (`200 OK`)**:
  ```json
  {
    "ok": true,
    "serverTime": "2026-11-29T10:00:00.000Z",
    "conveyor": "RUNNING",
    "pendingCommand": {
      "command": "SORT_TO_BIN",
      "orderId": "ORD-10401",
      "targetBin": "BOX A",
      "servoAngle": 30,
      "updatedAt": "2026-11-29 10:00:00"
    }
  }
  ```
  *Note: `conveyor` can be `"RUNNING"`, `"PAUSED"`, `"STOPPED"`, or `"EMERGENCY_STOPPED"`. If not `"RUNNING"`, ESP32 must set `GPIO 25` LOW immediately.*

---

### 5.2 Get Active Orders & Expected QR Payloads
`GET /api/hardware/orders/active`
- **Response (`200 OK`)**:
  ```json
  {
    "trashCount": 2,
    "orders": [
      {
        "id": "ORD-10401",
        "item_name": "12V 1A SMPS",
        "destination_city": "Pune",
        "status": "CONFIRMED",
        "assigned_bin": "BOX A",
        "servo_angle": 30,
        "qr_code_data": "PF|ORD-10401|12V 1A SMPS|Pune|BOX A"
      }
    ]
  }
  ```

---

### 5.3 IR Sensor 1 Trigger (Box Entered Conveyor)
`POST /api/hardware/ir1`
- **Request Body**:
  ```json
  {
    "detected": true,
    "orderId": "ORD-10401"
  }
  ```
  *(If `orderId` is omitted, the server automatically binds to the newest active order waiting in queue.)*
- **Response (`200 OK`)**:
  ```json
  {
    "success": true,
    "orderId": "ORD-10401",
    "assignedBin": "BOX A",
    "hardware": {
      "order_id": "ORD-10401",
      "ir1_detected": 1,
      "ir1_at": "2026-11-29 10:01:02",
      "qr_verified": 0,
      "ir3_detected": 0,
      "robo_sorted": 0
    }
  }
  ```

---

### 5.4 Camera QR Code Scan (Valid QR OR Empty/No-QR Box)
`POST /api/hardware/camera/scan`
- **Request Body (Valid QR)**:
  ```json
  {
    "qrData": "PF|ORD-10401|12V 1A SMPS|Pune|BOX A"
  }
  ```
- **Response (`200 OK`, Valid QR)**:
  ```json
  {
    "success": true,
    "trashed": false,
    "verified": true,
    "orderId": "ORD-10401",
    "destinationCity": "Pune",
    "assignedBin": "BOX A",
    "servoAngle": 30
  }
  ```
- **Request Body (Box With No QR / Empty Box)**:
  ```json
  {
    "qrData": "NO_QR"
  }
  ```
  *(Sending `""` or `null` behaves identically.)*
- **Response (`200 OK`, Trash Box)**:
  ```json
  {
    "success": true,
    "trashed": true,
    "orderId": "ORD-10401",
    "assignedBin": "BOX D",
    "servoAngle": 165,
    "trashCount": 3,
    "message": "No QR Code on parcel (ORD-10401)! Counted as Trash Product, routed to BOX D (Disposal) & Cancelled."
  }
  ```

---

### 5.5 IR Sensor 3 Trigger (Box Reached Robo Pick Zone)
`POST /api/hardware/ir3`
- **Request Body** (Real ESP32 should pass `"autoSort": false` so ESP32 physically moves the arm before confirming):
  ```json
  {
    "orderId": "ORD-10401",
    "detected": true,
    "autoSort": false
  }
  ```
- **Response (`200 OK`)**:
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
      "servoAngle": 30
    }
  }
  ```

---

### 5.6 Robo Arm Sort Confirmation (After Servo Pick & Place Completes)
`POST /api/hardware/robot/sort`
- **Request Body**:
  ```json
  {
    "orderId": "ORD-10401",
    "bin": "BOX A",
    "result": "SUCCESS"
  }
  ```
- **Response (`200 OK`)**:
  ```json
  {
    "success": true,
    "orderId": "ORD-10401",
    "assignedBin": "BOX A",
    "servoAngle": 30,
    "durationMs": 1420
  }
  ```

---

### 5.7 Fetch Trash Count & Logs
`GET /api/hardware/trash`
- **Response (`200 OK`)**:
  ```json
  {
    "trashCount": 3,
    "logs": [
      {
        "id": "trash-1732874500000",
        "order_id": null,
        "reason": "NO_QR_CODE",
        "assigned_bin": "BOX D",
        "detected_at": "2026-11-29 10:02:15"
      }
    ]
  }
  ```

---

## 6. Real-Time Socket.IO Events (Dashboard Sync)

| Event Name | Direction | Payload Summary |
|---|---|---|
| `order:created` | Server → UI | `{ orderId, primaryItemName, destinationCity, assignedBin, qrCodeData }` |
| `hardware:ir1_detected` | Server → UI | `{ orderId, city, assignedBin, timestamp }` |
| `hardware:qr_verified` | Server → UI | `{ orderId, qrData, itemName, destinationCity, assignedBin, servoAngle }` |
| `hardware:trash_detected` | Server → UI | `{ id, orderId, reason, assignedBin: "BOX D", trashCount }` |
| `hardware:ir3_detected` | Server → UI | `{ orderId, assignedBin, servoAngle, timestamp }` |
| `robot:action` | Server → UI | `{ orderId, action: "PICKING" \| "MOVING" \| "PLACING" \| "DONE", targetBin, servoAngle }` |
| `hardware:pipeline_updated` | Server → UI | `{ orderId, hardware, trashCount }` |
| `machine:status` | Server → UI | Full `MachineState` object (`ir1Sensor`, `cameraStatus`, `ir3Sensor`, `robot`, `conveyor`, `trashCount`) |

---

## 7. ESP32 Firmware Loop Architecture (Reference for Code Generation)

```text
SETUP:
  1. Connect WiFi (SSID, PASS)
  2. Init GPIO: IR1 (34 INPUT), IR3 (35 INPUT), Belt Relay (25 OUTPUT), E-STOP (33 INPUT_PULLUP)
  3. Init Wire (SDA=21, SCL=22) & PCA9685 PWM at 50Hz -> Move Robo Arm to HOME pose
  4. Init Serial2 (115200 baud) for ESP32-CAM QR module
  5. Send POST /api/hardware/heartbeat

MAIN LOOP:
  1. Check E-STOP (GPIO 33 == LOW):
     - Immediately stop belt (GPIO 25 = LOW) & detach/hold servos.
  2. Every 2000ms: POST /api/hardware/heartbeat
     - Read response.conveyor: if "RUNNING", set GPIO 25 HIGH; else set GPIO 25 LOW.
  3. Rising-edge detect IR1 (GPIO 34 == LOW, debounced 300ms):
     - Send POST /api/hardware/ir1 { "detected": true }
     - Store activeOrderId from response.
  4. When Serial2 receives QR string from ESP32-CAM (or timeout after box passes camera):
     - Send POST /api/hardware/camera/scan { "qrData": scannedString }
     - Store targetBin and targetAngle from response.
     - If response.trashed == true, targetAngle = 165 (BOX D).
  5. Rising-edge detect IR3 (GPIO 35 == LOW, debounced 300ms):
     - Pause conveyor belt briefly (GPIO 25 = LOW)
     - Send POST /api/hardware/ir3 { "orderId": activeOrderId, "detected": true, "autoSort": false }
     - Read targetAngle from response (30 / 75 / 120 / 165)
     - Execute Robo Arm sequence:
         a. Open Gripper -> Lower Shoulder/Elbow to Pick Pose
         b. Close Gripper
         c. Lift Shoulder -> Rotate Base Servo to targetAngle
         d. Lower to Bin -> Open Gripper -> Return to HOME Pose
     - Send POST /api/hardware/robot/sort { "orderId": activeOrderId, "bin": targetBin, "result": "SUCCESS" }
     - Resume conveyor belt (GPIO 25 = HIGH) & reset activeOrderId = ""
```
