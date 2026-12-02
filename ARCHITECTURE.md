# ParcelFlow — Architecture Document

## 1. System Overview

ParcelFlow follows a monolithic full-stack architecture with a single Express server serving both the API backend and the Vite-powered React frontend. All three portals (Customer, Operator, Admin) share one backend, one database, and one real-time communication layer.

```
┌──────────────────────────────────────────────────┐
│                   BROWSER                         │
│  ┌─────────────┬─────────────┬─────────────┐     │
│  │  Customer   │  Operator   │    Admin    │     │
│  │   Portal    │   Portal    │   Portal    │     │
│  └──────┬──────┴──────┬──────┴──────┬──────┘     │
│         │  React 19 + Vite 6 + TailwindCSS 4     │
│         └─────────────┬─────────────┘             │
│                       │ HTTP + WebSocket          │
└───────────────────────┼──────────────────────────┘
                        │
┌───────────────────────┼──────────────────────────┐
│              EXPRESS SERVER (Node.js)              │
│  ┌────────────────────┼────────────────────┐     │
│  │            API Router (routes.ts)       │     │
│  │  ┌──────────┐ ┌──────────┐ ┌─────────┐ │     │
│  │  │Auth      │ │Warehouse │ │Admin    │ │     │
│  │  │Middleware │ │Endpoints │ │Endpoints│ │     │
│  │  └──────────┘ └──────────┘ └─────────┘ │     │
│  └────────────────────┼────────────────────┘     │
│  ┌────────────────────┼────────────────────┐     │
│  │         Socket.io Server                │     │
│  └────────────────────┼────────────────────┘     │
│  ┌────────────────────┼────────────────────┐     │
│  │     Hardware Simulator Engine           │     │
│  └────────────────────┼────────────────────┘     │
│                       │                           │
│  ┌────────────────────┼────────────────────┐     │
│  │         SQLite (sql.js)                 │     │
│  │         parcelflow.sqlite               │     │
│  └─────────────────────────────────────────┘     │
└──────────────────────────────────────────────────┘
                        │
            (Wi-Fi HTTP + USB Webcam)
                        │
┌───────────────────────┼───────────────────────────────────────────────────┐
│              HARDWARE LAYER (2-ESP32, 2-IR-Sensor Cell)                   │
│  ┌──────────────────────┐  ┌──────────────┐  ┌─────────────────────────┐ │
│  │ ESP32 #1 (Conveyor)  │──│ IR1: GPIO 27 │  │ L298N + 12V DC Motor    │ │
│  │ conveyor-esp32       │──│ IR2: GPIO 26 │  │ (ENA=25, IN1=32, IN2=33)│ │
│  └──────────────────────┘  └──────────────┘  └─────────────────────────┘ │
│  ┌──────────────────────┐  ┌───────────────────────────────────────────┐ │
│  │ ESP32 #2 (Arm)       │──│ PCA9685 (SDA=21, SCL=22) -> 7 Servos      │ │
│  │ arm-esp32            │  │ 4x MG996R + 3x MG90S -> Bins 1–4          │ │
│  └──────────────────────┘  └───────────────────────────────────────────┘ │
│  ┌─────────────────────────────────────────────────────────────────────┐ │
│  │ Laptop USB Webcam (@zxing/browser) -> Optical QR Verification       │ │
│  └─────────────────────────────────────────────────────────────────────┘ │
└───────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Technology Stack

| Layer | Technology |
|---|---|
| Frontend Framework | React 19 with TypeScript |
| Build Tool | Vite 6 |
| CSS Framework | Tailwind CSS 4 (via `@tailwindcss/vite` plugin) |
| Icons | Lucide React |
| Charts | Recharts |
| Animations | Motion (Framer Motion) |
| Backend Runtime | Node.js (tsx for TypeScript execution) |
| HTTP Server | Express 4 |
| Database | SQLite via `sql.js` (in-memory, persisted to `parcelflow.sqlite`) |
| Real-time | Socket.io (server + client) |
| Authentication | Custom JWT (HMAC-SHA256) + PBKDF2 password hashing + Firebase Google Sign-In |
| Production Build | Vite (frontend) + esbuild (server) |

---

## 3. Directory Structure

```
parcelflow/
├── server.ts                    # Express + Socket.io entry point
├── src/
│   ├── App.tsx                  # Root component with AuthProvider and route guards
│   ├── main.tsx                 # React DOM entry
│   ├── index.css                # Tailwind CSS import
│   ├── types.ts                 # Shared TypeScript type definitions
│   ├── server/
│   │   ├── auth.ts              # JWT, PBKDF2 hashing, auth middleware
│   │   ├── db.ts                # SQLite initialization, schema, migrations
│   │   ├── routes.ts            # All REST API endpoints
│   │   ├── seed.ts              # Demo data seeding
│   │   ├── orderStateMachine.ts # Order status transition logic
│   │   └── hardware-simulator/
│   │       └── index.ts         # Conveyor/sensor/robot simulation engine
│   ├── portals/
│   │   ├── auth/
│   │   │   └── LoginPage.tsx    # Unified login/signup/forgot/reset page
│   │   ├── customer/
│   │   │   ├── CustomerPortal.tsx
│   │   │   ├── components/      # CustomerHeader, CartDrawer
│   │   │   └── pages/           # Home, Catalog, ProductDetail, Checkout,
│   │   │                        # Orders, Tracking, Invoice, Wishlist, Profile
│   │   ├── operator/
│   │   │   ├── OperatorPortal.tsx
│   │   │   ├── components/      # OperatorHeader, OperatorSidebar
│   │   │   └── pages/           # Dashboard, OrdersQueue, Picking, Packing,
│   │   │                        # Conveyor, Inventory, Alerts, Logs
│   │   └── admin/
│   │       ├── AdminPortal.tsx
│   │       ├── components/      # AdminHeader, AdminSidebar
│   │       └── pages/           # Analytics, Catalog, Inventory, Orders,
│   │                            # Billing, MachineAnalytics, Destinations, Settings
│   └── shared/
│       ├── components/          # Button, Card, Drawer, Modal, Table, Tabs, etc.
│       ├── layouts/             # PortalSwitcherHeader (global top bar)
│       ├── lib/
│       │   ├── api.ts           # apiFetch utility with auth headers
│       │   ├── firebase.ts      # Firebase Modular Web SDK initialization
│       │   ├── socket.ts        # Socket.io client singleton
│       │   └── formatters.ts    # Date, currency, number formatters
│       └── store/
│           ├── authContext.tsx   # AuthProvider with login/register/google/logout
│           └── toastContext.tsx  # Toast notification system
├── parcelflow.sqlite            # Persisted SQLite database file
├── .env                         # Environment configuration
└── package.json
```

---

## 4. Authentication Architecture

### Flow

1. **Login:** Client sends `POST /api/auth/login` with email + password → Server verifies password against PBKDF2 hash → Returns JWT token + user object.
2. **Registration:** Client sends `POST /api/auth/register` with name, email, password → Server creates user with hashed password → Returns JWT + user.
3. **Session Persistence:** JWT token and user object stored in `localStorage`. Restored on page refresh via `AuthProvider` initial state.
4. **API Authorization:** Every authenticated request includes `Authorization: Bearer <token>` header. Server middleware (`extractUserFromRequest`) decodes and verifies the JWT.
5. **Password Reset:** Client sends email to `POST /api/auth/forgot-password` → Server generates 6-digit token → Client submits token + new password to `POST /api/auth/reset-password`.

### JWT Structure

```
Header:  { alg: "HS256", typ: "JWT" }
Payload: { id, email, role, name, iat, exp }  (7-day expiry)
Signature: HMAC-SHA256(header.payload, JWT_SECRET)
```

### Password Hashing

```
PBKDF2(password, random_16byte_salt, 210000_iterations, 64_bytes, SHA-512)
Stored as: iterations:salt:hash
```

---

## 5. Role-Based Access Control

### Frontend Guards (App.tsx)

- Unauthenticated users → redirected to `/login`
- Authenticated users → restricted to their role's portal path
- `customer` → `/customer/*` only
- `operator` → `/operator/*` only
- `admin` → `/admin/*` only

### Backend Middleware (routes.ts)

| Middleware | Access Level |
|---|---|
| `requireUser` | Any authenticated user |
| `requireStaff` | Operator or Admin only |
| `requireAdmin` | Admin only |

### Data Isolation

- Customer orders: SQL `WHERE o.customer_id = ?` using authenticated user's ID
- Customer cart: SQL `WHERE c.customer_id = ?`
- Customer addresses: SQL `WHERE customer_id = ?`
- Invoice access: Verified `invoice.customer_id === user.id` for customers

---

## 6. Database Schema

The SQLite database contains the following tables:

| Table | Purpose |
|---|---|
| `users` | All user accounts (customer, operator, admin) |
| `categories` | Product categories |
| `products` | Product catalog |
| `reviews` | Product reviews |
| `wishlist_items` | Customer wishlists |
| `cart_items` | Shopping cart |
| `addresses` | Customer shipping addresses |
| `orders` | Order records |
| `order_items` | Line items per order |
| `order_status_history` | Audit trail of status transitions |
| `invoices` | GST invoice records |
| `inventory` | Stock quantities and thresholds |
| `picking_tasks` | Warehouse picking assignments |
| `packing_tasks` | Warehouse packing records |
| `destinations` | Canonical customer delivery hubs (`Maharashtra`, `Pune`, `Delhi`) |
| `bins` | Canonical 4 physical sorting bins (`Maharashtra`, `Pune`, `Delhi`, `Disposal`) |
| `qr_route_profiles` | Signed QR route demonstration profiles for Bins 1–3 |
| `sorting_logs` | Records of sorting operations |
| `disposal_events` | Disposal (Bin 4) routing & audit records (no QR labels generated) |
| `audit_logs` | Unified operator/system audit trail |
| `machine_status_log` | Hardware status audit trail |
| `alerts` | System alerts (disposal, stock thresholds, camera/hardware faults) |
| `expenses` | Warehouse operating expenses |
| `password_reset_tokens` | Password reset token records |

---

## 7. Real-Time Communication (Socket.io)

### Server → Client Events

| Event | Data | Purpose |
|---|---|---|
| `machine:status` | `MachineState` | Broadcast every 2s |
| `sensor:triggered` | `{ orderId }` | IR sensor detected parcel |
| `camera:frame` | `{ orderId, dimensions, barcode }` | Camera capture data |
| `robot:action` | `{ orderId, action, targetBin }` | Robotic arm step |
| `sorting:completed` | `{ orderId, bin, result, durationMs }` | Sort result |
| `order:status:changed` | `{ orderId, oldStatus, newStatus }` | Order transition |
| `alert:created` | Alert object | New system alert |
| `inventory:low_stock` | `{ productId, stockQuantity }` | Low stock warning |

### Client → Server Events

| Event | Data | Purpose |
|---|---|---|
| `conveyor:start` | — | Start conveyor motor |
| `conveyor:stop` | — | Stop conveyor |
| `conveyor:pause` | — | Pause conveyor |
| `conveyor:emergency_stop` | — | Emergency stop all |
| `debug:simulate_fault` | `{ target }` | Inject hardware fault |

---

## 8. Physical Pipeline Architecture & Hardware Simulation Engine

The hardware simulator (`src/server/hardware-simulator/index.ts`) mirrors the physical **2-IR-sensor, dual-ESP32** sorting cell when `HARDWARE_MODE=simulator`. ParcelFlow supports dual operational modes:
- **`HARDWARE_MODE=real`**: Real hardware pipeline driven by `conveyor-esp32` (IR1=GPIO 27 infeed, IR2=GPIO 26 pickup position + local ISR halt), `arm-esp32` (PCA9685 7-servo arm), and USB inspection webcam via `navigator.mediaDevices.getUserMedia` + `@zxing/browser`.
- **`HARDWARE_MODE=simulator`**: Virtual robotic arm command worker (`initHardwareSimulator`) executing the exact same `getNextCommandForDevice` -> `acknowledgeCommand` -> `completeCommand` lifecycle triggered by genuine scan and IR2 events.

Complete workflow:
`Customer Order -> Operator Picking & Packing -> QR Generation -> IR Sensor 1 (GPIO 27) -> Camera QR Verification -> IR Sensor 2 (GPIO 26) -> 7-Servo Robotic Arm Pick & Place -> Destination Bin (Bins 1–3, or Disposal Bin 4)`

```mermaid
sequenceDiagram
    autonumber
    actor Operator as Operator (Browser)
    participant Cam as USB Webcam (@zxing/browser)
    participant API as ParcelFlow Backend (Express)
    participant DB as SQLite (sql.js)
    participant ESP_C as Conveyor ESP32 (IR1=27, IR2=26, L298N)
    participant ESP_A as Arm ESP32 (PCA9685 7-Servo)
    participant UI as Sockets (All Portals)

    Operator->>API: POST /api/warehouse/labels/generate (PF1.<parcelId>.<orderId>.<DEST>.<mac10>)
    API->>DB: Record parcel (status: LABELED)
    Operator->>API: POST /api/warehouse/conveyor/infeed (Order: ON_CONVEYOR)
    ESP_C->>API: POST /api/hardware/ir-event (IR1: TRIGGERED)
    API->>DB: Correlate active parcel (Order: IR1_DETECTED)
    API->>ESP_C: Conveyor desired: HOLD (stop_and_scan)
    API->>UI: Emit sensor:triggered (IR1) & pipeline:state
    Cam->>API: POST /api/warehouse/scan (payload, source)
    API->>API: Verify HMAC-SHA256 & Canonical Destination (Bins 1–3)
    API->>DB: Parcel -> SCANNED, Queue SORT_TO_BIN command (QUEUED)
    API->>ESP_C: Conveyor desired: RUN
    API->>UI: Emit scan:result & pipeline:state
    Note over ESP_C,API: Parcel advances to robotic pickup station (IR2)
    ESP_C->>ESP_C: Hardware ISR halts L298N motor immediately (<1ms)
    ESP_C->>API: POST /api/hardware/ir-event (IR2: TRIGGERED at pick point)
    API->>DB: FIFO Match SCANNED parcel -> AT_PICK_POINT, Release Command -> RELEASED
    API->>ESP_C: Conveyor desired: HOLD
    API->>UI: Emit sensor:triggered (IR2), parcel:at_pick_point & pipeline:state
    ESP_A->>API: GET /api/hardware/commands/next?deviceId=arm-esp32
    API->>ESP_A: Return SORT_TO_BIN command (7-joint servoPreset, bin 1–4)
    ESP_A->>API: POST /api/hardware/commands/:id/ack
    API->>DB: Update parcel & order status -> SORTING
    Note over ESP_A: PCA9685 7-servo arm executes pick-and-place trajectory
    ESP_A->>API: POST /api/hardware/commands/:id/complete (durationMs, result: OK)
    API->>DB: Update parcel & order status -> SORTED/DISPOSED, increment bin parcel_count
    API->>ESP_C: Resume conveyor: RUN
    API->>UI: Emit sorting:completed & order:status_changed
```

---

## 9. Order State Machine

```
PLACED / ORDER_PLACED → CONFIRMED → PICKING → PICKED → PACKING → PACKED
                                                                   ↓
                                                             ON_CONVEYOR
                                                                   ↓
                                                             IR1_DETECTED  (IR1 GPIO 27 infeed checkpoint)
                                                                   ↓
                                                         ROUTE_IDENTIFIED
                                                                   ↓
                                                                SCANNED    (USB Camera @zxing/browser QR verified)
                                                                   ↓
                                                               DETECTED    (IR2 GPIO 26 robotic pick point)
                                                                   ↓
                                                                SORTING    (7-servo PCA9685 arm picking & placing)
                                                                   ↓
                                                                SORTED     (Placed into canonical destination bin 1–3)
                                                                   ↓
                                                             DISPATCHED → DELIVERED

PACKING / ON_CONVEYOR / IR1_DETECTED / SCANNED / SORTING → DISPOSED (Bin 4: unlabelled, damaged, or rejected)
Any* → CANCELLED
DELIVERED → RETURN_REQUESTED → RETURN_APPROVED / RETURN_REJECTED
```

State transitions are strictly enforced by `orderStateMachine.ts` which validates transition legitimacy before committing changes to the database.

---

## 10. API Structure

All endpoints are hosted under `/api/`:

| Prefix | Purpose | Auth Level |
|---|---|---|
| `/api/auth/*` | Login, register, forgot/reset password, Google login | Public / Rate-limited |
| `/api/hardware/*` | ESP32 device API (heartbeat, IR events, command queue, conveyor state) | `requireDeviceToken` |
| `/api/operator/*` | Operator live pipeline, camera scan, E-Stop, label studio | `requireStaff` |
| `/api/catalog/*` | Product catalog, categories, reviews | Public (read) / Auth (write) |
| `/api/cart/*` | Shopping cart CRUD | `requireUser` |
| `/api/wishlist/*` | Wishlist management | `requireUser` |
| `/api/addresses/*` | Address CRUD | `requireUser` |
| `/api/orders/*` | Order creation, viewing, customer tracking | `requireUser` |
| `/api/invoices/*` | GST invoice retrieval | `requireUser` |
| `/api/warehouse/*` | Queue, picking, packing, conveyor, alerts | `requireStaff` |
| `/api/inventory/*` | Stock & rack location management | `requireStaff` |
| `/api/analytics/*` | Dashboard analytics (excludes demo orders from revenue) | `requireAdmin` |
| `/api/admin/*` | User management & 7-servo PCA9685 bin configuration | `requireAdmin` |

---

## 11. Deployment Architecture

### Development

```bash
npm run dev    # tsx server.ts (Express + Vite middleware)
```

Express serves the Vite dev server as middleware, providing HMR for frontend and a single port for both API and UI.

### Production

```bash
npm run build  # vite build + esbuild server bundle
npm start      # node dist/server.cjs (serves static dist/)
```

In production, the Express server serves the pre-built static frontend from `dist/` and handles API routes.
