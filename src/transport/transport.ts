/**
 * One byte-level seam, three implementations: hidraw (Linux/node), WebHID
 * (desktop Chrome), Android USB-host. The protocol layer knows nothing about
 * which one it's talking to.
 */
export interface Transport {
  /** Send a 64-byte output report. */
  send(report: Uint8Array): Promise<void>;
  /** Await the next 64-byte input report, or null on timeout. */
  receive(timeoutMs: number): Promise<Uint8Array | null>;
  /** Discard queued input reports so a reply lines up with its request. */
  drain(): Promise<void>;
  close(): Promise<void>;
}

/** Send a request and await its reply. START/STOP send no reply — don't use this for them.
 *  Retries silent misses: reads are idempotent, and a retried SET_PROGRAM is a same-value
 *  write. Observed on hardware (fw 1.25): the charger occasionally misses the 1000 ms
 *  window right after program writes / actuator movement. */
export async function request(t: Transport, frame: Uint8Array, timeoutMs = 2000, attempts = 3): Promise<Uint8Array> {
  for (let i = 0; ; i++) {
    await t.drain();
    await t.send(frame);
    const reply = await t.receive(timeoutMs);
    if (reply) return reply;
    if (i >= attempts - 1) throw new Error("no reply from charger");
    await new Promise((r) => setTimeout(r, 150 * (i + 1)));
  }
}