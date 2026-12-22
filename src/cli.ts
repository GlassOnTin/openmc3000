#!/usr/bin/env -S node --experimental-strip-types
import { BATTERY_TYPES, MODES, buildSetProgram, isSetProgramAck, parseLive, parseSlotProgram, parseSystem, readLive, readSlotProgram, readSystem, start, stop } from "./protocol/commands.ts";
import type { Live, ProgramEdits, SlotProgram } from "./protocol/commands.ts";
import { checkReply } from "./protocol/frame.ts";
import { HidrawTransport } from "./transport/hidraw.ts";
import { request, type Transport } from "./transport/transport.ts";
import { C_CHARGE, C_DISCHARGE, C_TERMINATE, DEFAULT_V, FALLBACK, LIMIT, cutMinFor, rateMa } from "../web/src/defaults.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** --flag value pairs. */
const parseFlags = (args: string[]) => {
  const f: Record<string, string> = {};
  args.forEach((a, i) => { if (a.startsWith("--")) f[a.slice(2)] = args[i + 1] ?? ""; });
  return f;
};

async function live(t: Transport, slot: number) {
  const reply = await request(t, readLive(slot));
  if (!checkReply(reply)) throw new Error(`bad checksum on slot ${slot + 1} reply`);
  return parseLive(reply);
}

/** Tenths (≈0.1, PROTOCOL.md — not independently confirmed) in the device's display unit. */
function tempC(l: Live, unit: string): number {
  return unit === "F" ? (l.temperatureRaw / 10 - 32) * 5 / 9 : l.temperatureRaw / 10;
}

/** IR is device-measured and only sensible under load — 0 at idle and 65535 before any
 *  first measurement, so both print a dash. */
function fmt(l: Live, unit: string): string {
  const present = l.voltageMv > 0;
  const head = `slot ${l.slot + 1}: ${l.status.padEnd(9)} ${l.batteryType.padEnd(8)}`;
  if (!present) return head + "(empty)";
  const ir = l.resistanceMOhm && l.resistanceMOhm !== 0xffff ? String(l.resistanceMOhm).padStart(3) : " --";
  return head +
    `${(l.voltageMv / 1000).toFixed(3).padStart(6)}V ${String(l.currentMa).padStart(5)}mA ` +
    `${String(l.capacityMah).padStart(5)}mAh ${tempC(l, unit).toFixed(1).padStart(5)}C ${ir}mO`;
}

function programLine(p: SlotProgram): string {
  const mode = MODES[p.mode] ?? `unknown(${p.mode})`;
  return p.capacityMah
    ? `slot ${p.slot + 1}: ${p.batteryType.padEnd(8)} ${mode.padEnd(17)}` +
      `cap ${p.capacityMah}mAh chg ${p.chargeCurrentMa}mA dis ${p.dischargeCurrentMa}mA ` +
      `cut ${(p.dischargeCutMv / 1000).toFixed(3)}V end ${(p.chargeEndMv / 1000).toFixed(3)}V ` +
      `endI ${p.chargeEndCurrentMa}mA cutTime ${p.cutTimeMin}min`
    : `slot ${p.slot + 1}: ${p.batteryType.padEnd(8)} ${mode.padEnd(17)}(no program)`;
}

const CSV_HEADER = "time_iso,elapsed_s," +
  [1, 2, 3, 4].map((i) => `slot${i}_status,slot${i}_V,slot${i}_mA,slot${i}_mAh,slot${i}_degC,slot${i}_mOhm`).join(",");

function csvRow(t0: number, ls: Live[], unit: string): string {
  const cols = [new Date().toISOString(), ((Date.now() - t0) / 1000).toFixed(1)];
  for (let s = 0; s < 4; s++) {
    const l = ls[s];
    const present = l.voltageMv > 0;
    cols.push(...(present
      ? [l.status, (l.voltageMv / 1000).toFixed(3), String(l.currentMa), String(l.capacityMah),
         tempC(l, unit).toFixed(1), String(l.resistanceMOhm)]
      : ["", "", "", "", "", ""]));
  }
  return cols.join(",");
}

async function readProgram(t: Transport, slot0: number) {
  const reply = await request(t, readSlotProgram(slot0));
  if (!checkReply(reply)) throw new Error(`bad checksum on slot ${slot0 + 1} program reply`);
  return parseSlotProgram(reply);
}

/** Best-effort: the unit display setting is cosmetic here, so if the read flakes, assume °C. */
async function systemUnit(t: Transport): Promise<"F" | "C"> {
  try { return parseSystem(await request(t, readSystem())).tempUnit === "F" ? "F" : "C"; }
  catch { return "C"; }
}

async function main() {
  const cmd = process.argv[2] ?? "status";
  const t = new HidrawTransport();
  try {
    const unit = await systemUnit(t);
    switch (cmd) {
      case "status": {
        for (let s = 0; s < 4; s++) console.log(fmt(await live(t, s), unit));
        break;
      }
      case "system": {
        const s = parseSystem(await request(t, readSystem()));
        console.log(`serial ${s.serial}  firmware ${s.firmware}  hardware ${s.hardware}`);
        break;
      }
      case "programs": {
        for (let s = 0; s < 4; s++) console.log(programLine(await readProgram(t, s)));
        break;
      }
      case "set": {
        const slot = Number(process.argv[3]);
        if (!slot || slot < 1 || slot > 4) {
          console.error("set: pass a slot 1-4");
          process.exitCode = 2;
          break;
        }
        const fl = parseFlags(process.argv.slice(4));
        const running = await live(t, slot - 1);
        if (running.statusRaw > 0 && !("force" in fl)) {
          throw new Error(`slot ${slot} is ${running.status} — stop first, or pass --force`);
        }
        const cur = await readProgram(t, slot - 1);
        const type = fl.type ?? cur.batteryType;
        if (!(BATTERY_TYPES as readonly string[]).includes(type)) {
          console.error(`set: unknown type "${type}" (not in BATTERY_TYPES; cur slot reads "${cur.batteryType}")`);
          process.exitCode = 2;
          break;
        }
        const cap = Number(fl.cap ?? cur.capacityMah) || 0;
        if (!cap) {
          console.error("set: pass --cap <rated-mAh> — no capacity on the slot or the flag to derive currents from");
          process.exitCode = 2;
          break;
        }
        const mode = fl.mode ?? "charge";
        const modeIdx = (MODES as readonly string[]).indexOf(mode);
        if (modeIdx < 0) {
          console.error(`set: --mode must be one of ${MODES.join("|")}`);
          process.exitCode = 2;
          break;
        }
        const dv = DEFAULT_V[type];
        if (!dv) {
          console.error(`set: no DEFAULT_V entry for ${type}`);
          process.exitCode = 2;
          break;
        }
        const mV = (v: string) => Math.round(parseFloat(v) * 1000 / 10) * 10;
        // cutMinFor keys on "Break-in"; MODES spells that mode "storage/break-in".
        const cutTime = fl.cuttime ? Number(fl.cuttime) : cutMinFor(mode === "storage/break-in" ? "Break-in" : mode);
        // Fill everything the caller left out from the test-pinned defaults; the device
        // does not range-check, and an all-zero leftover field would be written as-is.
        const edits: ProgramEdits = {
          batteryType: (BATTERY_TYPES as readonly string[]).indexOf(type),
          capacityMah: cap,
          operationMode: modeIdx,
          chargeCurrentMa: Number(fl.chg ?? rateMa(cap, C_CHARGE, FALLBACK.chg, LIMIT.chg)),
          dischargeCurrentMa: Number(fl.dis ?? rateMa(cap, C_DISCHARGE, FALLBACK.dis, LIMIT.dis)),
          dischargeCutMv: fl.cut ? mV(fl.cut) : dv.cutMv,
          chargeEndMv: fl.end ? mV(fl.end) : dv.targetMv,
          chargeEndCurrentMa: Number(fl.endi ?? rateMa(cap, C_TERMINATE, FALLBACK.endi, LIMIT.endi)),
          cutTimeMin: cutTime,
        };
        const ack = await request(t, buildSetProgram(cur.raw, slot - 1, edits));
        if (!isSetProgramAck(ack)) throw new Error("no SET_PROGRAM ack (0xF0) from charger");
        console.log(programLine(await readProgram(t, slot - 1)));   // re-read: show what it holds now
        break;
      }
      case "watch": {
        const args = process.argv.slice(3);
        const csv = args.includes("--csv");
        const interval = (Number(args.find((a) => a !== "--csv")) || 1) * 1000;
        const t0 = Date.now();
        if (csv) console.log(CSV_HEADER);
        for (;;) {
          const ls = [];
          for (let s = 0; s < 4; s++) ls.push(await live(t, s));
          if (csv) console.log(csvRow(t0, ls, unit));
          else process.stdout.write(`\x1b[H\x1b[J${ls.map((l) => fmt(l, unit)).join("\n")}\n`);
          await sleep(interval);
        }
      }
      case "start":
        await t.send(start());   // no reply; the charger acts silently
        await sleep(1500);       // soft-start ramps over ~7s
        for (let s = 0; s < 4; s++) console.log(fmt(await live(t, s), unit));
        break;
      case "stop":
        await t.send(stop());
        await sleep(500);
        for (let s = 0; s < 4; s++) console.log(fmt(await live(t, s), unit));
        break;
      default:
        console.error("usage: mc3000 [status|system|programs|set 1-4 --cap N --mode charge|discharge [--type LiIon] | watch [interval-s] [--csv] | start|stop]\n" +
          "  set fills unspecified program fields from the test-pinned defaults (web/src/defaults.ts)");
        process.exitCode = 2;
    }
  } finally {
    await t.close();
  }
}

await main();