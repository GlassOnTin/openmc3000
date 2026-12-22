"""Send one MC3000 slot command over Bluetooth LE."""

import argparse
import asyncio
import signal
import sys

CHARACTERISTIC = "0000ffe1-0000-1000-8000-00805f9b34fb"
SCAN_TIMEOUT_S = 10.0
POST_SCAN_SETTLE_S = 0.3
CONNECT_TIMEOUT_S = 10.0
CONNECT_ATTEMPTS = 3
REQUEST_TIMEOUT_S = 8.0


def frame(opcode, payload):
    data = bytearray(20)
    data[0:3] = bytes((0x0F, opcode, payload))
    data[19] = sum(data[:19]) & 0xFF
    return data


def parse_advert_serial(manufacturer_data):
    """Extract the 6-digit ASCII serial from an MC3000 BLE manufacturer payload."""
    if not manufacturer_data:
        return None
    for payload in manufacturer_data.values():
        if len(payload) == 20 and (sum(payload[4:20]) & 0xFF) == 0:
            raw = payload[4:10]
            if raw.isdigit():
                return raw.decode("ascii")
    return None


def parse_version_serial(reply):
    """Extract the 6-digit ASCII serial from a BLE 0x57 version reply."""
    if len(reply) == 20 and reply[0] == 0x0F and reply[1] == 0x57:
        if (sum(reply[3:19]) & 0xFF) == 0:
            raw = reply[3:9]
            if raw.isdigit():
                return raw.decode("ascii")
    return None


async def find_device(scanner_cls, address, timeout=SCAN_TIMEOUT_S, adapter=None):
    """Stop scanning as soon as the target address is seen."""
    target = address.upper()
    found = asyncio.Event()
    result = {}

    def on_detect(device, adv):
        if device.address.upper() == target and not found.is_set():
            result["match"] = (device, adv)
            found.set()

    kwargs = {"detection_callback": on_detect}
    if adapter:
        kwargs["adapter"] = adapter
    async with scanner_cls(**kwargs):
        try:
            await asyncio.wait_for(found.wait(), timeout)
        except TimeoutError:
            raise RuntimeError(f"BLE device {address} not found during scan") from None
    return result["match"]


async def connect_client(client_cls, device, timeout=CONNECT_TIMEOUT_S, attempts=CONNECT_ATTEMPTS):
    """Retry transient BlueZ connect failures before any GATT command is sent."""
    try:
        from bleak.exc import BleakError
        transient = (TimeoutError, OSError, BleakError)
    except ImportError:
        transient = (TimeoutError, OSError)
    for attempt in range(1, attempts + 1):
        client = client_cls(device, timeout=timeout)
        try:
            await client.connect()
            return client
        except transient as exc:
            if attempt == attempts:
                raise
            print(f"BLE connect attempt {attempt}/{attempts} failed ({exc}); retrying", file=sys.stderr)
            await asyncio.sleep(0.5 * attempt)


async def execute(address, slot, on, expected_serial=None, adapter=None):
    from bleak import BleakClient, BleakScanner

    device, adv = await find_device(BleakScanner, address, SCAN_TIMEOUT_S, adapter=adapter)

    advert_serial = parse_advert_serial(getattr(adv, "manufacturer_data", None))
    if expected_serial is not None and advert_serial is not None and advert_serial != expected_serial:
        raise RuntimeError(
            f"BLE serial mismatch: advert reports {advert_serial}, expected {expected_serial}"
        )

    # Give BlueZ a moment after StopDiscovery before issuing Connect().
    await asyncio.sleep(POST_SCAN_SETTLE_S)
    notifications = asyncio.Queue()
    client = await connect_client(BleakClient, device, CONNECT_TIMEOUT_S, CONNECT_ATTEMPTS)
    try:
        await client.start_notify(CHARACTERISTIC, lambda _, data: notifications.put_nowait(bytes(data)))

        async def request(opcode, value, check_standard=True):
            while not notifications.empty():
                notifications.get_nowait()
            await client.write_gatt_char(CHARACTERISTIC, frame(opcode, value), response=True)

            async def receive():
                while True:
                    reply = await notifications.get()
                    if len(reply) != 20 or reply[0] != 0x0F or reply[1] != opcode:
                        continue
                    if not check_standard:
                        return reply
                    if reply[2] == value:
                        if sum(reply[:19]) & 0xFF != reply[19]:
                            raise ValueError("Invalid BLE response checksum")
                        return reply

            return await asyncio.wait_for(receive(), REQUEST_TIMEOUT_S)

        if expected_serial is not None and advert_serial is None:
            version = await request(0x57, 0x00, check_standard=False)
            ver_serial = parse_version_serial(version)
            if ver_serial != expected_serial:
                raise RuntimeError(
                    f"BLE serial mismatch: 0x57 reports {ver_serial or 'unknown'}, expected {expected_serial}"
                )

        if on:
            status = await request(0x55, slot - 1)
            if status[6] not in (0, 4) or int.from_bytes(status[9:11], "big") == 0:
                raise RuntimeError("START rejected: slot is not idle with a battery")
        await request(0x05 if on else 0xFE, 1 << (slot - 1))
        for _ in range(5):
            await asyncio.sleep(1)
            status = await request(0x55, slot - 1)
            if status[6] >= 128:
                if not on:
                    print(f"Slot reports error {status[6]} after STOP; slot is inactive", file=sys.stderr)
                    return
                raise RuntimeError(f"Slot reports error {status[6]}; check charger")
            active = status[6] in (1, 2, 3)
            if active == on:
                return
        raise RuntimeError(f"Command acknowledged but slot state is {status[6]}; check charger")
    finally:
        await client.disconnect()


async def run_with_signals(coro):
    loop = asyncio.get_running_loop()
    task = asyncio.current_task()
    installed = []
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, task.cancel)
            installed.append(sig)
        except (NotImplementedError, RuntimeError):
            pass
    try:
        await coro
    finally:
        for sig in installed:
            loop.remove_signal_handler(sig)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("address")
    parser.add_argument("slot", type=int, choices=range(1, 5))
    parser.add_argument("action", choices=("ON", "OFF"))
    parser.add_argument("--expected-serial", default=None)
    parser.add_argument("--adapter", default=None)
    args = parser.parse_args()
    try:
        asyncio.run(run_with_signals(
            execute(args.address, args.slot, args.action == "ON", args.expected_serial, args.adapter)
        ))
    except asyncio.CancelledError:
        print("BLE command cancelled", file=sys.stderr)
        sys.exit(143)


if __name__ == "__main__":
    main()
