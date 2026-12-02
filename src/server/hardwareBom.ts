import type { HardwareComponentItem } from '../types';

export type VerifiedBomSeedItem = Omit<HardwareComponentItem, 'updated_at'>;

/**
 * Verified electronics & hardware BOM extracted from docs/REAL_HARDWARE_SETUP.md,
 * firmware/README.md, firmware/ConveyorESP32/ConveyorESP32.ino, and
 * firmware/RoboticArmESP32/RoboticArmESP32.ino.
 *
 * Quantities marked `null` indicate hardware present in project wiring/records
 * whose exact spare/piece count has not yet been physically counted in BOM docs.
 */
export const VERIFIED_PROJECT_HARDWARE_BOM: readonly VerifiedBomSeedItem[] = [
  {
    id: 'hw-esp32-devkit',
    name: 'ESP32 DevKit V1 Boards',
    category: 'Controllers',
    part_number: 'ESP-WROOM-32 DevKit V1',
    verified_quantity: 2,
    spare_quantity: null,
    usage_status: 'IN_USE',
    location: 'Control Panel (Rig)',
    pin_mapping: 'ESP32 #1 Conveyor: GPIO 25, 32, 33, 27, 26 | ESP32 #2 Arm: SDA GPIO 21, SCL GPIO 22',
    notes: 'Two dedicated ESP32 microcontrollers: conveyor motor/IR unit and 7-servo arm controller.'
  },
  {
    id: 'hw-l298n-driver',
    name: 'L298N Dual H-Bridge Motor Driver',
    category: 'Motor Drivers',
    part_number: 'L298N H-Bridge Module',
    verified_quantity: 1,
    spare_quantity: null,
    usage_status: 'IN_USE',
    location: 'Conveyor Base Enclosure',
    pin_mapping: 'ENA = GPIO 25 (5kHz PWM) | IN1 = GPIO 32 | IN2 = GPIO 33 | OUT1/OUT2 -> 12V Motor',
    notes: 'Controls 12V DC conveyor speed and forward/coast/brake interlock states.'
  },
  {
    id: 'hw-lm2596-buck',
    name: 'LM2596 DC-DC Buck Converter',
    category: 'Power',
    part_number: 'LM2596S Step-Down (12V to 5V)',
    verified_quantity: 1,
    spare_quantity: null,
    usage_status: 'IN_USE',
    location: 'Power Distribution Rail',
    pin_mapping: '12V SMPS Input -> 5.0V Regulated Logic Rail for ESP32 #1 & L298N 5V',
    notes: 'Isolated from PCA9685 high-current servo V+ rail to prevent motor inductive spikes on servos.'
  },
  {
    id: 'hw-ir-sensors',
    name: 'Optical IR Break-Beam Sensors',
    category: 'Sensors',
    part_number: 'IR Break-Beam / Obstacle Module',
    verified_quantity: 2,
    spare_quantity: null,
    usage_status: 'IN_USE',
    location: 'Conveyor IR1 Scan Zone & IR2 Pick Point',
    pin_mapping: 'IR1 = GPIO 27 (Camera Zone) | IR2 = GPIO 26 (Local ISR Motor Arrest, Active LOW)',
    notes: 'IR1 triggers QR scan window; IR2 executes local <1ms hardware interrupt halt under gripper.'
  },
  {
    id: 'hw-pca9685-pwm',
    name: 'PCA9685 16-Channel PWM Servo Controller',
    category: 'Controllers',
    part_number: 'PCA9685 12-Bit I2C Driver (0x40)',
    verified_quantity: 1,
    spare_quantity: null,
    usage_status: 'IN_USE',
    location: 'Arm Base Controller',
    pin_mapping: 'I2C SDA = GPIO 21 | SCL = GPIO 22 (400kHz) | Channels CH0–CH6 @ 50Hz',
    notes: 'Drives all 7 servo PWM channels via I2C; logic VCC isolated from high-current servo V+ terminal.'
  },
  {
    id: 'hw-mg996r-servos',
    name: 'MG996R High-Torque Metal Gear Servos',
    category: 'Motors & Servos',
    part_number: 'MG996R Metal Gear Servo (180°)',
    verified_quantity: 4,
    spare_quantity: null,
    usage_status: 'IN_USE',
    location: 'Arm Base, Shoulder, Elbow & Wrist Pitch',
    pin_mapping: 'PCA9685 CH0 (Base), CH1 (Shoulder), CH2 (Elbow), CH3 (Wrist Pitch)',
    notes: 'Primary load-bearing arm joints powered from dedicated 5V–6V servo PSU.'
  },
  {
    id: 'hw-mg90s-servos',
    name: 'MG90S Micro Metal Gear Servos',
    category: 'Motors & Servos',
    part_number: 'MG90S Micro Servo',
    verified_quantity: 3,
    spare_quantity: null,
    usage_status: 'IN_USE',
    location: 'Arm Wrist Roll, Gripper & Aux',
    pin_mapping: 'PCA9685 CH4 (Wrist Roll), CH5 (Gripper), CH6 (Auxiliary / Stabilizer)',
    notes: 'Lightweight end-effector wrist rotation, gripper claw clamp, and auxiliary axis.'
  },
  {
    id: 'hw-12v-dc-motor',
    name: '12V DC Geared Conveyor Motor',
    category: 'Motors & Servos',
    part_number: '12V DC Geared Motor',
    verified_quantity: 1,
    spare_quantity: null,
    usage_status: 'IN_USE',
    location: 'Conveyor Drive Roller',
    pin_mapping: 'Connected to L298N OUT1 / OUT2 terminals',
    notes: 'No rotary encoder attached; conveyor runs open-loop via L298N PWM duty cycle.'
  },
  {
    id: 'hw-12v-smps',
    name: '12V SMPS Power Supply',
    category: 'Power',
    part_number: '12V DC Mains SMPS Adapter (>=3A)',
    verified_quantity: 1,
    spare_quantity: null,
    usage_status: 'IN_USE',
    location: 'Main Power Input',
    pin_mapping: '12V+ / GND -> L298N Motor Supply & LM2596 Input + Common GND bus',
    notes: 'Supplies main conveyor drive motor and LM2596 logic buck converter.'
  },
  {
    id: 'hw-servo-psu',
    name: 'Regulated 5V–6V Servo Power Supply',
    category: 'Power',
    part_number: 'Dedicated 5V–6V High-Current PSU (5A–8A)',
    verified_quantity: 1,
    spare_quantity: null,
    usage_status: 'IN_USE',
    location: 'Arm Servo Power Rail',
    pin_mapping: 'Connected directly to PCA9685 V+ screw terminal; shares common GND',
    notes: 'Dedicated servo power rail prevents ESP32 brownout resets under multi-servo load.'
  },
  {
    id: 'hw-usb-camera',
    name: 'USB Webcam (QR Inspection Camera)',
    category: 'Sensors',
    part_number: 'USB UVC Webcam',
    verified_quantity: 1,
    spare_quantity: null,
    usage_status: 'IN_USE',
    location: 'Overhead Scan Rig -> Laptop USB',
    pin_mapping: 'Direct Laptop USB -> Browser @zxing/browser optical QR scanner',
    notes: 'Mounted over IR1 conveyor scan zone for high-contrast QR decoding (35–40mm optimal size).'
  },
  {
    id: 'hw-wiring-harness',
    name: 'Jumper Wires & Common-Ground Interconnect Harness',
    category: 'Wiring & Accessories',
    part_number: 'Dupont / Terminal Block Harness',
    verified_quantity: null,
    spare_quantity: null,
    usage_status: 'UNCONFIRMED',
    location: 'Rig Control Panel',
    pin_mapping: 'Common GND bus across SMPS, Servo PSU, LM2596, L298N, PCA9685 & both ESP32 boards',
    notes: 'Quantity not confirmed in project docs — update verified piece count after physical inspection.'
  },
  {
    id: 'hw-usb-cables',
    name: 'Micro-USB Data / Flashing Cables',
    category: 'Wiring & Accessories',
    part_number: 'USB-A to Micro-USB',
    verified_quantity: null,
    spare_quantity: null,
    usage_status: 'UNCONFIRMED',
    location: 'Operator Workstation',
    pin_mapping: 'ESP32 #1 & ESP32 #2 Arduino IDE firmware flash / serial power',
    notes: 'Quantity not confirmed in BOM records — confirm exact cable count at workstation.'
  }
] as const;
