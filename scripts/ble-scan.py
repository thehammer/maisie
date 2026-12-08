#!/usr/bin/env python3
"""
Maisie BLE scanner — ad hoc investigation tool.
Scans for nearby BLE advertisements and decodes known formats.
"""

import asyncio
import struct
import sys
from datetime import datetime
from bleak import BleakScanner
from bleak.backends.device import BLEDevice
from bleak.backends.scanner import AdvertisementData

# Known company IDs (subset)
COMPANY_IDS = {
    0x004C: "Apple",
    0x0006: "Microsoft",
    0x0075: "Samsung",
    0x00E0: "Google",
    0x0059: "Nordic Semiconductor",
    0x02E5: "Espressif",
    0x0157: "Garmin",
    0x0087: "Garmin",
    0x0171: "Amazon",
    0x038F: "Google (Nest)",
    0x0499: "Ruuvi Innovations",
    0x02AA: "Tile",
}

# Apple continuity message types
APPLE_TYPES = {
    0x02: "iBeacon",
    0x05: "AirDrop",
    0x07: "AirPods",
    0x08: "Hey Siri",
    0x09: "AirPlay Dest",
    0x0A: "AirPlay Src",
    0x0B: "MagicSwitch",
    0x0C: "Handoff",
    0x0D: "Tethering Target",
    0x0E: "Nearby Action",
    0x0F: "Nearby Info",
    0x10: "Find My",
    0x12: "Homekit",
}

devices: dict[str, dict] = {}


def decode_manufacturer_data(data: dict[int, bytes]) -> list[str]:
    notes = []
    for company_id, payload in data.items():
        company = COMPANY_IDS.get(company_id, f"0x{company_id:04X}")
        if company_id == 0x004C:  # Apple
            if len(payload) >= 2:
                msg_type = payload[0]
                type_name = APPLE_TYPES.get(msg_type, f"type=0x{msg_type:02X}")
                notes.append(f"Apple/{type_name} ({len(payload)}B)")
            else:
                notes.append(f"Apple ({len(payload)}B)")
        else:
            notes.append(f"{company} ({len(payload)}B)")
    return notes


def decode_service_data(data: dict[str, bytes]) -> list[str]:
    notes = []
    for uuid, payload in data.items():
        short = uuid.upper()[:8]
        # BTHome uses 0xFCD2
        if "FCD2" in uuid.upper():
            notes.append(f"BTHome ({len(payload)}B)")
        # Eddystone uses 0xFEAA
        elif "FEAA" in uuid.upper():
            notes.append(f"Eddystone ({len(payload)}B)")
        # HomeKit 0x004E (via service UUID)
        elif "0000004E" in uuid.upper() or "0000FFF0" in uuid.upper():
            notes.append(f"HomeKit ({len(payload)}B)")
        else:
            notes.append(f"svc:{short} ({len(payload)}B)")
    return notes


def on_device(device: BLEDevice, adv: AdvertisementData):
    addr = device.address
    name = device.name or adv.local_name or ""
    rssi = adv.rssi

    mfr_notes = decode_manufacturer_data(adv.manufacturer_data)
    svc_notes = decode_service_data(adv.service_data)
    all_notes = mfr_notes + svc_notes

    entry = {
        "name": name,
        "rssi": rssi,
        "notes": all_notes,
        "services": list(adv.service_uuids),
        "seen": datetime.now().strftime("%H:%M:%S"),
    }

    is_new = addr not in devices
    devices[addr] = entry

    if is_new:
        note_str = ", ".join(all_notes) if all_notes else ""
        name_str = f" [{name}]" if name else ""
        svc_str = f" svc:{len(adv.service_uuids)}" if adv.service_uuids else ""
        print(f"  {addr}{name_str}  {rssi} dBm  {note_str}{svc_str}")


async def scan(duration: int = 15):
    print(f"\nScanning for {duration}s — {datetime.now().strftime('%H:%M:%S')}")
    print("-" * 70)
    scanner = BleakScanner(detection_callback=on_device)
    await scanner.start()
    await asyncio.sleep(duration)
    await scanner.stop()
    print("-" * 70)
    print(f"Found {len(devices)} devices\n")

    # Summary sorted by RSSI
    print("=== Summary (strongest first) ===")
    for addr, d in sorted(devices.items(), key=lambda x: x[1]["rssi"], reverse=True):
        name = f" [{d['name']}]" if d['name'] else ""
        notes = ", ".join(d["notes"]) if d["notes"] else "no adv data"
        print(f"  {d['rssi']:4} dBm  {addr}{name}  {notes}")


if __name__ == "__main__":
    duration = int(sys.argv[1]) if len(sys.argv) > 1 else 15
    asyncio.run(scan(duration))
