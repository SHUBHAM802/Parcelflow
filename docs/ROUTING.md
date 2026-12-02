# ParcelFlow Canonical 4-Bin Destination Routing Architecture

**Author:** ParcelFlow Core Logistics Engine  
**Version:** 3.0  
**Scope:** Canonical 4-bin sorting architecture (`src/shared/bins.ts`).

---

## 1. Routing Model Overview

In the ParcelFlow automated sorting system, parcels are routed into **4 canonical physical bins**:

1. **Bin 1 — Maharashtra** (`MAHARASHTRA`, selectable at customer checkout)
2. **Bin 2 — Pune** (`PUNE`, selectable at customer checkout)
3. **Bin 3 — Delhi** (`DELHI`, selectable at customer checkout)
4. **Bin 4 — Disposal** (`DISPOSAL`, non-checkout operational bin for damaged, unlabelled, or rejected parcels)

> **Critical Invariants:**  
> - Customer checkout and address creation strictly accept only `Maharashtra`, `Pune`, or `Delhi`.  
> - QR shipping labels (`PF1.<parcelId>.<orderId>.<MAHARASHTRA|PUNE|DELHI>.<mac10>`) and Route QR cards are never generated for `Disposal`.  
> - When scanning a parcel, the backend verifies the HMAC signature and cross-checks both `orderId` and `routeCode` against the stored order destination.  
> - Confirmed physical boxes without a valid readable QR (or marked damaged at Packing Station) are routed to **Disposal (Bin 4)** and recorded in `disposal_events` + `audit_logs`.

---

## 2. Canonical Bin Allocation Table

| Bin Number | Bin ID | Label | Code | Customer Selectable | Role | Default Base Angle |
|---|---|---|---|---|---|---|
| **Bin 1** | `bin-1` | `Maharashtra` | `MAHARASHTRA` | Yes | Regional Destination Hub | `35°` |
| **Bin 2** | `bin-2` | `Pune` | `PUNE` | Yes | Local Metro Hub | `65°` |
| **Bin 3** | `bin-3` | `Delhi` | `DELHI` | Yes | Northern NCR Hub | `95°` |
| **Bin 4** | `bin-4` | `Disposal` | `DISPOSAL` | No | Reject / Unlabelled / Damaged (`is_disposable_fallback = 1`) | `155°` |

---

## 3. Administrative Dynamic Configuration

All 4 canonical bins and 3 QR route profiles are persisted in SQLite:
- Administrators can tune 7-servo kinematic angles via **Admin Portal > Destination Bins** (`PUT /api/admin/bins/:binId`) and trigger **Test Move** (`POST /api/admin/bins/:binId/test-move`).
- Servo angles (`servo_preset_json`) are transmitted directly in hardware command payloads so ESP32 firmware requires no hardcoded destination degrees.
