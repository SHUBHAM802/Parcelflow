export type Role = 'customer' | 'operator' | 'admin';

export interface User {
  id: string;
  name: string;
  email: string;
  role: Role;
  phone?: string;
  avatar_url?: string;
  firebase_uid?: string;
  created_at?: string;
}

export interface Category {
  id: string;
  name: string;
  slug: string;
}

export interface Product {
  id: string;
  sku?: string;
  name: string;
  category_id: string;
  category_name?: string;
  category_slug?: string;
  description: string;
  price: number;
  discount_percent: number;
  rating: number;
  rating_count: number;
  image_url: string;
  warehouse_rack_location: string;
  weight_grams: number;
  stock_quantity: number;
  low_stock_threshold?: number;
}

export interface Review {
  id: string;
  product_id: string;
  customer_id: string;
  customer_name: string;
  rating: number;
  comment: string;
  created_at: string;
}

export interface CartItem extends Product {
  cart_item_id: string;
  quantity: number;
}

export interface Address {
  id: string;
  customer_id: string;
  label: string;
  full_name: string;
  phone: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  pincode: string;
  is_default: number;
}

export type OrderStatus =
  | 'ORDER_PLACED'
  | 'PLACED'
  | 'CONFIRMED'
  | 'OPERATOR_QUEUE'
  | 'PICKING'
  | 'PICKED'
  | 'QR_GENERATED'
  | 'QR_ATTACHED'
  | 'PACKING'
  | 'PACKED'
  | 'CONVEYOR_READY'
  | 'ON_CONVEYOR'
  | 'IR1_DETECTED'
  | 'QR_SCANNING'
  | 'SCANNING'
  | 'QR_VERIFIED'
  | 'SCANNED'
  | 'ROUTE_IDENTIFIED'
  | 'DETECTED'
  | 'AT_PICK_POINT'
  | 'ROBOT_READY'
  | 'ROBOT_COMMAND_ACCEPTED'
  | 'ROBOT_PICKING'
  | 'ROBOT_MOVING_TO_BIN'
  | 'ROBOT_PLACING'
  | 'SORTING'
  | 'SORTED'
  | 'COMPLETED'
  | 'EXCEPTION'
  | 'REJECTED'
  | 'DISPOSAL'
  | 'DISPOSED'
  | 'DISPATCHED'
  | 'DELIVERED'
  | 'PAYMENT_FAILED'
  | 'CANCELLED'
  | 'RETURN_REQUESTED'
  | 'RETURN_APPROVED'
  | 'RETURN_REJECTED';

export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED' | 'REFUNDED';

export interface Order {
  id: string;
  customer_id: string;
  customer_name?: string;
  customer_email?: string;
  customer_phone?: string;
  address_id: string;
  destination_city: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  payment_method: string;
  subtotal: number;
  gst_amount: number;
  total_amount: number;
  assigned_bin?: string | null;
  assigned_bin_id?: string | null;
  created_at: string;
  updated_at: string;
  item_count?: number;
  primary_item_name?: string;
  primary_item_image?: string;
  recipient_name?: string;
  recipient_phone?: string;
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  pincode?: string;
  invoice_id?: string;
  primary_rack_location?: string;
  picking_status?: string;
  packing_status?: string;
  items_summary?: string | null;
  parcel_id?: string | null;
  label_payload?: string | null;
  label_print_count?: number;
  first_printed_at?: string | null;
  last_printed_at?: string | null;
}

export interface OrderItem {
  id: string;
  order_id: string;
  product_id: string;
  sku?: string;
  name: string;
  image_url: string;
  quantity: number;
  unit_price: number;
  warehouse_rack_location?: string;
  weight_grams?: number;
}

export interface OrderStatusHistory {
  id: string;
  order_id: string;
  status: OrderStatus;
  note?: string;
  changed_at: string;
}

export interface Invoice {
  id: string;
  order_id: string;
  gstin: string;
  issued_at: string;
  customer_name: string;
  customer_email: string;
  customer_phone?: string;
  destination_city: string;
  total_amount: number;
  subtotal: number;
  gst_amount: number;
  payment_status: PaymentStatus;
  payment_method: string;
  order_date: string;
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  pincode?: string;
}

export interface PickingTask {
  id: string;
  order_id: string;
  status: 'PENDING' | 'PICKING' | 'PICKED';
  assigned_operator_id?: string;
  picked_at?: string;
}

export interface PackingTask {
  id: string;
  order_id: string;
  status: 'PENDING' | 'PACKING' | 'PACKED';
  weight_grams?: number;
  dimensions?: string;
  packed_at?: string;
}

export interface Destination {
  id: string;
  city: string;
  bin_label: string;
  servo_deflection_angle?: number;
  pin_mapping?: number;
  countToday?: number;
}

export interface SortingLog {
  id: string;
  order_id: string;
  detected_at: string;
  destination_city: string;
  assigned_bin: string;
  sort_result: 'SUCCESS' | 'FAILED' | 'MANUAL_OVERRIDE';
  duration_ms: number;
}

export interface MachineState {
  esp32: 'ONLINE' | 'OFFLINE';
  wifi: 'CONNECTED' | 'DISCONNECTED';
  sensor: 'ACTIVE' | 'IDLE';
  conveyor: 'RUNNING' | 'STOPPED' | 'PAUSED' | 'EMERGENCY_STOPPED';
  robot: 'READY' | 'BUSY' | 'IDLE' | 'FAULT';
  motorRpm: number;
  activeOrderId: string | null;
  activeOrderCity: string | null;
  activeOrderBin: string | null;
  cameraFps: number;
  cameraResolution: string;
}

export interface AlertItem {
  id: string;
  type:
    | 'LOW_STOCK'
    | 'OUT_OF_STOCK'
    | 'DISPOSAL_DETECTED'
    | 'CAMERA_DISCONNECTED'
    | 'HARDWARE_ERROR'
    | 'MACHINE_OFFLINE'
    | 'SENSOR_FAULT'
    | 'SORT_FAILED'
    | 'SCAN_TIMEOUT'
    | string;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  resolved: number;
  is_read?: number;
  read_at?: string | null;
  resolved_at?: string | null;
  resolved_by?: string | null;
  order_id?: string | null;
  product_id?: string | null;
  created_at: string;
}

export interface DisposalEvent {
  id: string;
  order_id: string | null;
  parcel_id: string | null;
  bin_id: string;
  source: string;
  reason: string;
  raw_payload?: string | null;
  operator_id?: string | null;
  device_id?: string | null;
  created_at: string;
}

export interface ExpenseItem {
  id: string;
  category: string;
  description: string;
  amount: number;
  date: string;
}

export interface WarehouseQueue {
  newOrders: Order[];
  picking: Order[];
  packing: Order[];
  ready: Order[];
  conveyor: Order[];
  dispatched: Order[];
  disposed?: Order[];
}

export interface HardwareComponentItem {
  id: string;
  name: string;
  category: 'Controllers' | 'Sensors' | 'Motor Drivers' | 'Motors & Servos' | 'Power' | 'Wiring & Accessories';
  part_number: string;
  verified_quantity: number | null;
  spare_quantity: number | null;
  usage_status: 'IN_USE' | 'SPARE' | 'FAULTY' | 'UNCONFIRMED';
  location: string;
  pin_mapping: string;
  notes: string;
  updated_at: string;
}

export interface OperatorDashboardSummary {
  ordersToday: number;
  packingPendingCount: number;
  packedReadyCount: number;
  labelsPrintedTotal: number;
  labelsPendingCount: number;
  labelsEligibleTotal?: number;
  labelsPrintedReadyCount?: number;
  labelsBlockedCount?: number;
  sortedToday: number;
  disposalCount: number;
  bins: Bin[];
  recentOrders: Order[];
  recentActivity: Array<{
    id: string;
    timestamp: string;
    parcelId: string | null;
    orderId: string | null;
    productSummary: string | null;
    scanResult: string;
    destination: string;
    routingState: string;
  }>;
}

export interface DashboardData {
  kpis: {
    totalOrders: number;
    totalOrdersDelta: string;
    totalRevenue: number;
    totalRevenueDelta: string;
    totalCustomers: number;
    totalCustomersDelta: string;
    pendingPayments: number;
    totalInventoryUnits: number;
    deliveredCount: number;
  };
  revenueByDay: { date: string; revenue: number; orders: number }[];
  statusCounts: { status: string; count: number }[];
  topProducts: {
    id: string;
    name: string;
    price: number;
    image_url: string;
    units_sold: number;
    total_sales: number;
    stock_quantity: number;
  }[];
  warehouseMetrics: {
    totalSorts: number;
    sortSuccessRate: number;
    avgSortTimeMs: number;
    machineUptime: string;
  };
}

// ── Pipeline Domain Types ────────────────────────────────

export interface Bin {
  id: string;
  bin_number: number;
  label: string;
  category_id: string | null;
  category_name?: string;
  is_overflow: number;
  is_disposable_fallback?: number;
  servo_preset_json: string;
  is_active: number;
  parcel_count: number;
  updated_at: string;
}

export interface RouteProfile {
  id: string;
  code: string;
  name: string;
  city: string;
  target_bin_id: string;
  target_bin_label?: string;
  target_bin_number?: number;
  is_disposable_fallback: number;
  is_active: number;
  qr_code_payload: string;
  notes?: string;
  created_at?: string;
  updated_at?: string;
}

export interface ServoJointCalibration {
  id: string;
  joint_index: number;
  joint_name: string;
  servo_model: 'MG996R' | 'MG90S';
  pca_channel: number;
  min_angle: number;
  max_angle: number;
  min_pulse_us: number;
  max_pulse_us: number;
  default_angle: number;
  trim_offset: number;
  updated_at: string;
}

export interface Parcel {
  id: string;
  order_id: string;
  label_version: number;
  label_payload: string;
  label_print_count: number;
  first_printed_at: string | null;
  last_printed_at: string | null;
  status: 'LABELED' | 'SCANNED' | 'AT_PICK_POINT' | 'SORTING' | 'SORTED' | 'FAILED';
  assigned_bin_id: string | null;
  bin_label?: string;
  bin_number?: number;
  scanned_at: string | null;
  at_pick_point_at: string | null;
  sorted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ScanEvent {
  id: string;
  parcel_id: string | null;
  order_id?: string | null;
  product_summary?: string | null;
  destination_label?: string | null;
  routing_state?: string | null;
  command_status?: string | null;
  raw_payload: string;
  source: 'browser_camera' | 'python_camera' | 'manual' | 'simulator';
  result: 'ACCEPTED' | 'DUPLICATE' | 'INVALID_FORMAT' | 'BAD_CHECKSUM' | 'UNKNOWN_PARCEL' | 'WRONG_STATE' | 'BUSY' | 'DISPOSABLE_FALLBACK' | 'REJECTED';
  reason: string | null;
  operator_id: string | null;
  device_id: string | null;
  decode_ms: number | null;
  created_at: string;
}

export interface HardwareCommand {
  id: string;
  device_id: string;
  type: 'SORT_TO_BIN' | 'CONVEYOR_RUN' | 'CONVEYOR_STOP' | 'E_STOP';
  parcel_id: string | null;
  bin_id: string | null;
  payload_json: string;
  status: 'QUEUED' | 'SENT' | 'ACKED' | 'DONE' | 'FAILED' | 'EXPIRED';
  attempts: number;
  idempotency_key: string;
  created_at: string;
  completed_at: string | null;
  failure_reason: string | null;
}

export interface PipelineFault {
  id: string;
  type: string;
  parcel_id: string | null;
  detail: string | null;
  created_at: string;
  acked_at: string | null;
  acked_by: string | null;
}

export type ChecklistStepStatus = 'verified' | 'processing' | 'fault' | 'pending';

export interface ParcelProgressStep {
  key: string;
  label: string;
  status: ChecklistStepStatus;
  timestamp: string | null;
  source: string | null;
  parcelId: string | null;
  result: string | null;
  detail?: string | null;
}

export interface ParcelProgressReport {
  orderId: string | null;
  parcelId: string | null;
  productSummary: string | null;
  sku: string | null;
  quantity: number;
  destination: string;
  binNumber: number | null;
  binLabel: string;
  orderStatus: string | null;
  parcelStatus: string | null;
  qrPayload: string | null;
  qrVerified: boolean;
  isDisposal: boolean;
  disposalReason?: string | null;
  steps: ParcelProgressStep[];
}

export type DestinationVerificationStatus =
  | 'NOT_SCANNED'
  | 'SCANNING'
  | 'VERIFIED'
  | 'DESTINATION_MISMATCH'
  | 'SCAN_ERROR';

export interface FixedDestinationLabelCard {
  binId: 'bin-1' | 'bin-2' | 'bin-3';
  binNumber: 1 | 2 | 3;
  destination: 'Pune' | 'Maharashtra' | 'Delhi';
  payload: 'PUNE' | 'MAHARASHTRA' | 'DELHI';
  code: 'PN' | 'MH' | 'DEL';
  imageUrl: string;
  status: DestinationVerificationStatus;
  isExpectedForActiveOrder: boolean;
  verifiedAt?: string | null;
  message?: string | null;
}

export interface DestinationVerificationCandidateOrder {
  id: string;
  destination_city: string;
  expectedDestination: string | null;
  expectedCode: string | null;
  status: string;
  customer_name: string | null;
  productSummary: string | null;
  parcel_id?: string | null;
}

export interface DestinationVerificationState {
  activeOrder: DestinationVerificationCandidateOrder | null;
  candidateOrders: DestinationVerificationCandidateOrder[];
  verification: {
    orderId: string | null;
    expectedDestination: string | null;
    expectedCode: string | null;
    scannedPayload: string | null;
    scannedDestination: string | null;
    scannedCode: string | null;
    status: DestinationVerificationStatus;
    scanSource: string | null;
    message: string | null;
    verifiedAt: string | null;
    updatedAt: string | null;
  };
  labels: FixedDestinationLabelCard[];
}
