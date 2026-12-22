import asyncio
import importlib.util
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("ble_command", Path(__file__).parent.parent / "bridge" / "ble_command.py")
ble = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ble)

# Real manufacturer payload captured from MC3000 serial 100083 (fw 1.25 / hw 2.2)
CAPTURED_MFR = {52203: b"7\xa8\xa9\x94100083\x01\x00\x00\x00\x00\x01\x19\x16\x00\xa3"}
CAPTURED_VER = bytes.fromhex("0f5700313030303833010000000001191600a38c")


class FakeAdv:
    def __init__(self, mfr):
        self.manufacturer_data = mfr


class FakeDevice:
    def __init__(self, address):
        self.address = address


class FakeScanner:
    devices = {}

    def __init__(self, detection_callback, adapter=None):
        self.detection_callback = detection_callback
        self.adapter = adapter

    async def __aenter__(self):
        for addr, (dev, adv) in self.devices.items():
            self.detection_callback(FakeDevice(addr), adv)
        return self

    async def __aexit__(self, *args):
        return None


class FakeClient:
    writes = []
    status = 0
    voltage = 1280
    acknowledge = True
    version_reply = CAPTURED_VER
    connected_count = 0
    disconnected_count = 0
    connect_failures = []
    sleep_event = None

    def __init__(self, device, timeout):
        self.device = device

    async def connect(self):
        if type(self).connect_failures:
            raise type(self).connect_failures.pop(0)
        type(self).connected_count += 1

    async def disconnect(self):
        type(self).disconnected_count += 1

    async def __aenter__(self):
        await self.connect()
        return self

    async def __aexit__(self, *args):
        await self.disconnect()
        return None

    async def start_notify(self, characteristic, callback):
        self.callback = callback

    async def write_gatt_char(self, characteristic, data, response):
        self.writes.append(bytes(data))
        opcode, value = data[1:3]
        if opcode == 0x57:
            self.callback(None, self.version_reply)
            return
        if opcode == 5 and self.acknowledge:
            type(self).status = 1
        if opcode == 0xFE and self.acknowledge:
            type(self).status = 0
        reply = ble.frame(opcode, value)
        if opcode == 0x55:
            reply[6] = self.status
            reply[9:11] = self.voltage.to_bytes(2, "big")
            reply[19] = sum(reply[:19]) & 255
        self.callback(None, reply)


class CommandTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        FakeClient.writes = []
        FakeClient.status = 0
        FakeClient.voltage = 1280
        FakeClient.acknowledge = True
        FakeClient.version_reply = CAPTURED_VER
        FakeClient.connected_count = 0
        FakeClient.disconnected_count = 0
        FakeClient.connect_failures = []
        FakeScanner.devices = {"94:A9:A8:37:CB:EB": ("fake-dev", FakeAdv(CAPTURED_MFR))}
        fake_bleak = types.SimpleNamespace(BleakClient=FakeClient, BleakScanner=FakeScanner)
        self.bleak = patch.dict(sys.modules, {"bleak": fake_bleak})
        self.bleak.start()
        self.sleep = patch.object(ble.asyncio, "sleep", return_value=None)
        self.sleep.start()

    async def asyncTearDown(self):
        self.sleep.stop()
        self.bleak.stop()

    def test_parse_advert_and_version_serial(self):
        self.assertEqual(ble.parse_advert_serial(CAPTURED_MFR), "100083")
        self.assertEqual(ble.parse_version_serial(CAPTURED_VER), "100083")
        self.assertIsNone(ble.parse_advert_serial({123: b"\x00" * 20}))
        bad_chk = bytearray(CAPTURED_MFR[52203])
        bad_chk[-1] ^= 0x01
        self.assertIsNone(ble.parse_advert_serial({52203: bytes(bad_chk)}))

    async def test_start_uses_one_slot_mask_and_verifies_state(self):
        await ble.execute("94:A9:A8:37:CB:EB", 3, True, expected_serial="100083")
        self.assertEqual([(p[1], p[2]) for p in FakeClient.writes], [(0x55, 2), (5, 4), (0x55, 2)])
        self.assertTrue(all(sum(p[:19]) & 255 == p[19] for p in FakeClient.writes))

    async def test_advert_serial_mismatch_rejects_without_connecting(self):
        with self.assertRaisesRegex(RuntimeError, "serial mismatch"):
            await ble.execute("94:A9:A8:37:CB:EB", 1, True, expected_serial="999999")
        self.assertEqual(FakeClient.connected_count, 0)

    async def test_version_fallback_checks_serial_when_advert_missing(self):
        FakeScanner.devices = {"94:A9:A8:37:CB:EB": ("fake-dev", FakeAdv({}))}
        await ble.execute("94:A9:A8:37:CB:EB", 2, True, expected_serial="100083")
        self.assertEqual([(p[1], p[2]) for p in FakeClient.writes], [(0x57, 0), (0x55, 1), (5, 2), (0x55, 1)])

        FakeClient.writes = []
        with self.assertRaisesRegex(RuntimeError, "serial mismatch"):
            await ble.execute("94:A9:A8:37:CB:EB", 2, True, expected_serial="999999")
        self.assertEqual([(p[1], p[2]) for p in FakeClient.writes], [(0x57, 0)])

    async def test_start_rejects_empty_slot(self):
        FakeClient.voltage = 0
        with self.assertRaisesRegex(RuntimeError, "not idle"):
            await ble.execute("94:A9:A8:37:CB:EB", 1, True)
        self.assertEqual([p[1] for p in FakeClient.writes], [0x55])

    async def test_ack_without_running_is_not_success(self):
        FakeClient.acknowledge = False
        with self.assertRaisesRegex(RuntimeError, "acknowledged"):
            await ble.execute("94:A9:A8:37:CB:EB", 1, True)

    async def test_stop_does_not_send_start(self):
        FakeClient.status = 1
        await ble.execute("94:A9:A8:37:CB:EB", 4, False)
        self.assertEqual([(p[1], p[2]) for p in FakeClient.writes], [(0xFE, 8), (0x55, 3)])

    async def test_stop_accepts_error_status_as_inactive(self):
        FakeClient.status = 0x87
        FakeClient.acknowledge = False
        await ble.execute("94:A9:A8:37:CB:EB", 1, False)
        self.assertEqual([(p[1], p[2]) for p in FakeClient.writes], [(0xFE, 1), (0x55, 0)])

    async def test_cancel_disconnects_ble_client_cleanly(self):
        self.sleep.stop()
        orig_sleep = asyncio.sleep
        entered = asyncio.Event()

        async def slow_sleep(delay):
            if delay < 1:
                return
            entered.set()
            await orig_sleep(30)

        with patch.object(ble.asyncio, "sleep", side_effect=slow_sleep):
            task = asyncio.create_task(ble.run_with_signals(ble.execute("94:A9:A8:37:CB:EB", 1, True)))
            await entered.wait()
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertEqual(FakeClient.connected_count, 1)
        self.assertEqual(FakeClient.disconnected_count, 1)

    async def test_connect_retries_transient_failure(self):
        FakeClient.connect_failures = [TimeoutError("boom")]
        await ble.execute("94:A9:A8:37:CB:EB", 1, True, expected_serial="100083")
        self.assertEqual(FakeClient.connected_count, 1)
        self.assertEqual(FakeClient.disconnected_count, 1)

    async def test_connect_does_not_retry_cancellation(self):
        FakeClient.connect_failures = [asyncio.CancelledError()]
        with self.assertRaises(asyncio.CancelledError):
            await ble.execute("94:A9:A8:37:CB:EB", 1, True, expected_serial="100083")
        self.assertEqual(FakeClient.connected_count, 0)


if __name__ == "__main__":
    unittest.main()
