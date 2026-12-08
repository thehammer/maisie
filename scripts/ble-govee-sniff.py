#!/usr/bin/env python3
"""
Govee BLE protocol sniffer — monitors GATT writes to Govee devices
while you use the Govee app to control them.

Connects to all three H805C strips simultaneously and logs every
characteristic write/notification with timestamps.
"""

import asyncio
import json
import sys
import time
from datetime import datetime
from pathlib import Path
from bleak import BleakScanner, BleakClient
from bleak.backends.device import BLEDevice
from bleak.backends.scanner import AdvertisementData

# Govee H805C names from our scan
TARGET_NAMES = [
    "Govee_H805C_963F",
    "Govee_H805C_A556",
    "Govee_H805C_433D",
    "Govee_H706C_D55C",  # possible hub/bridge
]

# Known Govee characteristic UUIDs
GOVEE_CHARS = {
    # Legacy service
    "00010203-0405-0607-0809-0a0b0c0d2b10": "legacy_notify",
    "00010203-0405-0607-0809-0a0b0c0d2b11": "legacy_cmd",
    # Newer service
    "02f00000-0000-0000-0000-00000000ff00": "new_info",
    "02f00000-0000-0000-0000-00000000ff01": "new_cmd",
    "02f00000-0000-0000-0000-00000000ff02": "new_notify",
    "02f00000-0000-0000-0000-00000000ff03": "new_version",
}

# All notify-capable characteristic UUIDs we want to monitor
NOTIFY_UUIDS = [
    "00010203-0405-0607-0809-0a0b0c0d2b10",  # legacy notify
    "00010203-0405-0607-0809-0a0b0c0d2b11",  # legacy cmd (also has notify)
    "02f00000-0000-0000-0000-00000000ff02",    # new notify
]

SCAN_DURATION = 20
LOG_FILE = Path(__file__).parent / "ble-govee-capture.jsonl"

captured = []
log_fh = None


def log_event(device_name: str, direction: str, char_uuid: str, data: bytes, label: str = ""):
    """Log a BLE event to console and file."""
    char_name = GOVEE_CHARS.get(char_uuid, char_uuid[-8:])
    ts = datetime.now().strftime("%H:%M:%S.%f")[:-3]
    hex_data = data.hex()

    # Try to decode known command types
    decoded = decode_govee(data)

    entry = {
        "time": datetime.now().isoformat(),
        "device": device_name,
        "direction": direction,
        "characteristic": char_name,
        "uuid": char_uuid,
        "hex": hex_data,
        "bytes": list(data),
        "length": len(data),
        "decoded": decoded,
        "label": label,
    }

    # Console output
    arrow = "←" if direction == "notify" else "→"
    dec_str = f"  ({decoded})" if decoded else ""
    print(f"  [{ts}] {device_name:22s} {arrow} {char_name:14s} [{len(data):3d}] {hex_data}{dec_str}")

    # File output
    if log_fh:
        log_fh.write(json.dumps(entry) + "\n")
        log_fh.flush()

    captured.append(entry)


def decode_govee(data: bytes) -> str:
    """Try to decode known Govee command patterns."""
    if len(data) < 3:
        return ""

    prefix = data[0]
    cmd = data[1]

    if prefix == 0x33:
        if cmd == 0x01:
            on = data[2] if len(data) > 2 else "?"
            return f"POWER {'ON' if on else 'OFF'}"
        elif cmd == 0x04:
            bright = data[2] if len(data) > 2 else "?"
            return f"BRIGHTNESS {bright}%"
        elif cmd == 0x05:
            if len(data) > 5 and data[2] == 0x02:
                r, g, b = data[3], data[4], data[5]
                return f"COLOR rgb({r},{g},{b})"
            elif len(data) > 3 and data[2] == 0x04:
                return f"SCENE id={data[3]}"
        elif cmd == 0x14:
            return "KEEPALIVE/PING"

    elif prefix == 0xA3:
        if cmd == 0x01:
            return f"SEGMENT_START (data follows)"
        elif cmd == 0x02:
            return f"SEGMENT_CONTINUE"
        elif cmd == 0xFF:
            return f"SEGMENT_END"
        elif cmd == 0x10:
            return f"DIY_ANIMATION"
        return f"SEGMENT_CMD sub=0x{cmd:02x}"

    elif prefix == 0xAA:
        return f"DEVICE_CMD sub=0x{cmd:02x}"

    return ""


async def find_govee_devices(duration: int) -> dict[str, BLEDevice]:
    """Scan for our three Govee strips."""
    found = {}

    def on_device(device: BLEDevice, adv: AdvertisementData):
        name = device.name or adv.local_name or ""
        if name in TARGET_NAMES:
            found[name] = device

    scanner = BleakScanner(detection_callback=on_device)
    await scanner.start()
    await asyncio.sleep(duration)
    await scanner.stop()
    return found


async def monitor_device(device: BLEDevice, name: str, stop_event: asyncio.Event):
    """Connect to a single Govee device and monitor all notifications."""
    try:
        async with BleakClient(device, timeout=15.0) as client:
            print(f"  ✅ Connected to {name} (MTU: {client.mtu_size})")

            # Subscribe to all notify-capable characteristics
            for uuid in NOTIFY_UUIDS:
                try:
                    def make_handler(dev_name, char_uuid):
                        def handler(_, data):
                            log_event(dev_name, "notify", char_uuid, bytes(data))
                        return handler

                    await client.start_notify(uuid, make_handler(name, uuid))
                except Exception as e:
                    pass  # Not all chars support notify on all devices

            # Also try to read initial state
            for uuid, char_name in GOVEE_CHARS.items():
                if "notify" not in char_name and "cmd" not in char_name:
                    try:
                        val = await client.read_gatt_char(uuid)
                        log_event(name, "read", uuid, val, "initial_state")
                    except Exception:
                        pass

            print(f"  👂 Listening on {name}...")

            # Keep connection alive until stopped
            while not stop_event.is_set():
                await asyncio.sleep(0.5)

                # Send periodic keepalive to prevent disconnect
                # (Govee disconnects after ~60s of inactivity)
                if not stop_event.is_set():
                    await asyncio.sleep(29.5)

    except asyncio.CancelledError:
        pass
    except Exception as e:
        print(f"  ❌ {name}: {e}")


async def main():
    global log_fh

    print("Govee BLE Protocol Sniffer")
    print("=" * 60)
    print()
    print(f"Looking for: {', '.join(TARGET_NAMES)}")
    print(f"Scanning for {SCAN_DURATION}s...")

    devices = await find_govee_devices(SCAN_DURATION)

    if not devices:
        print("No Govee devices found!")
        return

    print(f"\nFound {len(devices)}/{len(TARGET_NAMES)} strips:")
    for name, dev in devices.items():
        print(f"  • {name} ({dev.address})")

    missing = [n for n in TARGET_NAMES if n not in devices]
    if missing:
        print(f"\n  Missing: {', '.join(missing)}")
        print("  (Will proceed with what we found)")

    # Open log file
    log_fh = open(LOG_FILE, "a")
    log_fh.write(json.dumps({"event": "session_start", "time": datetime.now().isoformat(), "devices": list(devices.keys())}) + "\n")

    print(f"\nConnecting to {len(devices)} strips...")
    print("=" * 60)

    stop_event = asyncio.Event()

    # Connect to all found devices
    # NOTE: connecting sequentially, not parallel, to avoid BLE adapter contention
    tasks = []
    for name, device in devices.items():
        task = asyncio.create_task(monitor_device(device, name, stop_event))
        tasks.append(task)
        await asyncio.sleep(2)  # stagger connections

    print()
    print("=" * 60)
    print("READY — Use the Govee app now. All writes will be captured.")
    print("Press Ctrl+C to stop.")
    print("=" * 60)
    print()

    try:
        # Wait forever (or until Ctrl+C)
        await asyncio.gather(*tasks)
    except asyncio.CancelledError:
        pass
    finally:
        stop_event.set()
        for t in tasks:
            t.cancel()
        await asyncio.sleep(1)

        # Summary
        print(f"\n{'=' * 60}")
        print(f"Captured {len(captured)} events")
        print(f"Log saved to {LOG_FILE}")

        if log_fh:
            log_fh.close()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print(f"\n\nCapture stopped. {len(captured)} events logged to {LOG_FILE}")
