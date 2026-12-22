import { buildFrame, be16, REPORT_SIZE } from "./frame.ts";

export const Cmd = {
  START: 0x05,        // begin the program loaded in each slot. No reply.
  LIVE: 0x55,         // per-slot live telemetry
  SYSTEM: 0x5a,       // system settings
  SLOT_PROGRAM: 0x5f, // per-slot program (battery type, currents, cutoffs)
  SET_PROGRAM: 0x11,  // write a slot program; device acks with 0xF0
  STOP: 0xfe,         // halt all slots. No reply.
} as const;

export const BATTERY_TYPES = [
  "LiIon", "LiFe", "LiIo4.35", "NiMH", "NiCd", "NiZn", "Eneloop", "RAM",
] as const;

/** buf[5] of a LIVE reply. 0-4 are running states; 0x80-0xFF are error codes
 *  (DataExplorer's own source comment: "0x80--0xff：error code"). It collapses every
 *  one of them to a single "Error", so the specific meanings below come from the
 *  device's front-panel display, not from DataExplorer. Only codes seen on hardware
 *  are named; the rest are shown raw rather than guessed. */
export const STATUS = ["standby", "charge", "discharge", "resting", "finish"] as const;
export const ERROR_STATUS: Record<number, string> = {
  0x87: "timer cut",   // the slot's CUT TIME expired — seen on the MC3000 display, fw 1.25
};
/** Human-readable status for a LIVE status byte. */
export function statusName(raw: number): string {
  return STATUS[raw] ?? (raw >= 0x80 ? (ERROR_STATUS[raw] ?? `error(0x${raw.toString(16)})`) : `unknown(0x${raw.toString(16)})`);
}
export const isErrorStatus = (raw: number): boolean => raw >= 0x80;

/** Operation-mode byte. Mapping `0=Charge 1=Refresh 2=Storage/Break-in 3=Discharge 4=Cycle`
 *  from PROTOCOL.md (LIVE mode field) — read off the front panel, not verified on hardware. */
export const MODES = ["charge", "refresh", "storage/break-in", "discharge", "cycle"] as const;

export const readLive = (slot: number) => buildFrame(Cmd.LIVE, [0x00, slot]);
export const readSlotProgram = (slot: number) => buildFrame(Cmd.SLOT_PROGRAM, [0x00, slot]);
export const readSystem = () => buildFrame(Cmd.SYSTEM, [0x00, 0x00]);

/**
 * START and STOP take a single 0x00 data byte and elicit **no reply** — the
 * charger acts silently. Poll LIVE to observe the state change.
 *
 * DataExplorer 4.0.6 declares both opcodes but leaves the calls commented out
 * (SkyRC/src/gde/device/skyrc/MC3000UsbPort.java:183-230); they work.
 */
export const start = () => buildFrame(Cmd.START, [0x00]);
export const stop = () => buildFrame(Cmd.STOP, [0x00]);

export interface Live {
  slot: number;
  batteryType: string;
  mode: number;
  status: string;
  statusRaw: number;
  voltageMv: number;
  currentMa: number;
  capacityMah: number;
  /** Bytes 22-23. Matches U·I while charging/discharging; in standby it reads a stale
   *  non-zero value (meaning unknown). Trust only when statusRaw is 1 or 2. */
  powerMw: number;
  /** Raw temperature word. ≈0.1 °C (304 → 30.4 °C), scale not independently confirmed. */
  temperatureRaw: number;
  /** Bytes 16-17, internal resistance in mΩ. Device-measured; sensible under load. `0` at
   *  idle and `65535` before any first measurement — both mean "no IR available". */
  resistanceMOhm: number;
  /** Bytes 20-21, accumulated energy in mWh (firmware ≥ 1.05). */
  energyMwh: number;
}

/**
 * Offsets cross-checked against DataExplorer's MC3000.convertDataBytes() and
 * verified against firmware 1.25. voltage/current/capacity/status and powerMw are
 * verified; powerMw (firmware ≥ 1.05) read 3015 mW at 3.646 V × 826 mA.
 * The caller must have drained the input queue — an undrained read is one report stale.
 */
export function parseLive(r: Uint8Array): Live {
  const statusRaw = r[5];
  return {
    slot: r[1],
    batteryType: BATTERY_TYPES[r[2]] ?? `unknown(${r[2]})`,
    mode: r[3],
    statusRaw,
    status: statusName(statusRaw),
    voltageMv: be16(r, 8),
    currentMa: be16(r, 10),
    capacityMah: be16(r, 12),
    temperatureRaw: be16(r, 14),
    powerMw: be16(r, 22),
    resistanceMOhm: be16(r, 16),
    energyMwh: be16(r, 20),
  };
}

/**
 * Build a SET_PROGRAM (0x11) frame that writes a slot's program back with optional
 * field overrides. `readReply` is a 0x5F SLOT_PROGRAM reply for that slot; the write
 * frame is a repack of it (the write layout differs from the read layout). Verified on
 * firmware 1.25 by identity-write + single-field round-trip; layout from DataExplorer
 * MC3000.java getBuffer() (firmware > 1.11 branch). NOT valid for firmware ≤ 1.11.
 *
 * Overrides are in the same units the device reports (mA, mV).
 */
export interface ProgramEdits {
  batteryType?: number;
  operationMode?: number;
  capacityMah?: number;
  chargeCurrentMa?: number;
  dischargeCurrentMa?: number;
  dischargeCutMv?: number;
  chargeEndMv?: number;
  chargeEndCurrentMa?: number;
  /** Safety cut-off time, minutes — TOTAL elapsed program time, not per-phase. The
   *  charger terminates with a "timer cut" error (status 0x87) when the whole program
   *  runs this long (confirmed fw 1.25 at 180 and 990 min). NOT clamped by the device. */
  cutTimeMin?: number;
}

export function buildSetProgram(readReply: Uint8Array, slot: number, o: ProgramEdits = {}): Uint8Array {
  const rb = readReply;
  const w = new Uint8Array(REPORT_SIZE);
  w.set([0x0f, 0x20, 0x11, 0x00, slot, rb[3]]);
  w[6] = rb[5]; w[7] = rb[6];        // capacity
  w[8] = rb[4];                      // operation mode
  w.set(rb.subarray(7, 21), 9);      // charge current .. charge resting (14 bytes)
  w[23] = rb[31];                    // discharge resting time
  w[24] = rb[21];                    // cycle mode
  w[25] = rb[22];                    // peak sense voltage
  w[26] = rb[23];                    // trickle current
  w[27] = rb[30];                    // trickle time
  w[28] = rb[26];                    // cut temperature
  w[29] = rb[27]; w[30] = rb[28];    // cut time
  w[31] = rb[24]; w[32] = rb[25];    // restart voltage
  const put16 = (i: number, v: number) => { w[i] = (v >> 8) & 0xff; w[i + 1] = v & 0xff; };
  if (o.batteryType !== undefined) w[5] = o.batteryType;
  if (o.capacityMah !== undefined) put16(6, o.capacityMah);
  if (o.operationMode !== undefined) w[8] = o.operationMode;
  if (o.chargeCurrentMa !== undefined) put16(9, o.chargeCurrentMa);
  if (o.dischargeCurrentMa !== undefined) put16(11, o.dischargeCurrentMa);
  if (o.dischargeCutMv !== undefined) put16(13, o.dischargeCutMv);
  if (o.chargeEndMv !== undefined) put16(15, o.chargeEndMv);
  if (o.chargeEndCurrentMa !== undefined) put16(17, o.chargeEndCurrentMa);
  if (o.cutTimeMin !== undefined) put16(29, o.cutTimeMin);   // write bytes 29-30 (read 27-28)
  let sum = 0;                       // checksum = sum(w[2..32]) inclusive
  for (let i = 2; i <= 32; i++) sum += w[i];
  w[33] = sum & 0xff;
  w[34] = 0xff; w[35] = 0xff;
  return w;
}

/** SET_PROGRAM acks with a report whose first byte is 0xF0. */
export const isSetProgramAck = (r: Uint8Array): boolean => r[0] === 0xf0;

export interface System {
  serial: string;
  firmware: string;
  hardware: string;
  /** Device settings (read-only — no known write command). Offsets from DataExplorer
   *  SystemSettings (MC3000.java:96-118). */
  beepOn: boolean;        // byte 9 (beep tone; 0 = off)
  tempUnit: "C" | "F";    // byte 8
  uiMode: number;         // byte 7
  lcdOffRaw: number;      // byte 14 (menu index; units uncertain)
  hiddenChem: string[];   // bytes 10-13, 32 — chemistries hidden in the front-panel menu
}

export interface SlotProgram {
  slot: number;
  batteryType: string;
  mode: number;
  capacityMah: number;
  chargeCurrentMa: number;
  dischargeCurrentMa: number;
  /** Discharge cut-off (low target), mV — bytes 11-12. */
  dischargeCutMv: number;
  /** Charge-end / target voltage (high target), mV — bytes 13-14. */
  chargeEndMv: number;
  /** Charge termination current, mA — bytes 15-16. */
  chargeEndCurrentMa: number;
  /** Safety cut-off time, minutes — bytes 27-28. 0x87 "timer cut" fires at this. */
  cutTimeMin: number;
  /** The raw 0x5F reply — pass to buildSetProgram() to write it back with edits. */
  raw: Uint8Array;
}

/** Decode a SLOT_PROGRAM (0x5F) reply. Offsets verified on fw 1.25 for the current fields. */
export function parseSlotProgram(r: Uint8Array): SlotProgram {
  return {
    slot: r[1],
    batteryType: BATTERY_TYPES[r[3]] ?? `unknown(${r[3]})`,
    mode: r[4],
    capacityMah: be16(r, 5),
    chargeCurrentMa: be16(r, 7),
    dischargeCurrentMa: be16(r, 9),
    dischargeCutMv: be16(r, 11),
    chargeEndMv: be16(r, 13),
    chargeEndCurrentMa: be16(r, 15),
    cutTimeMin: be16(r, 27),
    raw: r,
  };
}

/** Decode the SYSTEM (0x5A) reply — machine-id block at offset 16, settings below it.
 *  Verified on fw 1.25. Settings are read-only (no known write command). */
export function parseSystem(r: Uint8Array): System {
  const mid = r.subarray(16, 32);
  const serial = String.fromCharCode(...mid.subarray(0, 6)).replace(/[^\x20-\x7e]/g, "");
  const hidden: string[] = [];
  if (r[10] === 1) hidden.push("LiFe");
  if (r[11] === 1) hidden.push("LiIo4.35");
  if (r[12] === 1) hidden.push("Eneloop");
  if (r[13] === 1) hidden.push("NiZn");
  if (r[32] === 1) hidden.push("RAM");
  return {
    serial,
    firmware: `${mid[11]}.${String(mid[12]).padStart(2, "0")}`,
    hardware: `${Math.floor(mid[13] / 10)}.${mid[13] % 10}`,
    beepOn: r[9] !== 0,
    tempUnit: r[8] === 1 ? "F" : "C",
    uiMode: r[7],
    lcdOffRaw: r[14],
    hiddenChem: hidden,
  };
}
