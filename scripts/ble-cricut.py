#!/usr/bin/env python3
"""
Targeted GATT connection to suspected Cricut device.
CoreBluetooth UUID: 8C6673BA-5BBC-3F4A-9CDC-A445BAC3FFDB
Company ID: 0x0065 (shared with HP — Cricut uses it too)
"""
import asyncio
import json
import struct
from datetime import datetime
from bleak import BleakClient, BleakScanner
from bleak.backends.device import BLEDevice

TARGET_UUID = "8C6673BA-5BBC-3F4A-9CDC-A445BAC3FFDB"

# Known GATT service names for context
KNOWN_SERVICES = {
    "00001800-0000-1000-8000-00805f9b34fb": "Generic Access",
    "00001801-0000-1000-8000-00805f9b34fb": "Generic Attribute",
    "0000180a-0000-1000-8000-00805f9b34fb": "Device Information",
    "0000180f-0000-1000-8000-00805f9b34fb": "Battery Service",
    "00001812-0000-1000-8000-00805f9b34fb": "Human Interface Device (HID)",
    "0000fe59-0000-1000-8000-00805f9b34fb": "Nordic DFU",
    "6e400001-b5a3-f393-e0a9-e50e24dcca9e": "Nordic UART",
    "0000ffc0-0000-1000-8000-00805f9b34fb": "Cricut?",
}

KNOWN_CHARS = {
    "00002a00-0000-1000-8000-00805f9b34fb": "Device Name",
    "00002a01-0000-1000-8000-00805f9b34fb": "Appearance",
    "00002a04-0000-1000-8000-00805f9b34fb": "Peripheral Preferred Connection Parameters",
    "00002a24-0000-1000-8000-00805f9b34fb": "Model Number String",
    "00002a25-0000-1000-8000-00805f9b34fb": "Serial Number String",
    "00002a26-0000-1000-8000-00805f9b34fb": "Firmware Revision String",
    "00002a27-0000-1000-8000-00805f9b34fb": "Hardware Revision String",
    "00002a28-0000-1000-8000-00805f9b34fb": "Software Revision String",
    "00002a29-0000-1000-8000-00805f9b34fb": "Manufacturer Name String",
    "00002a4a-0000-1000-8000-00805f9b34fb": "HID Information",
    "00002a4b-0000-1000-8000-00805f9b34fb": "Report Map",
    "00002a4c-0000-1000-8000-00805f9b34fb": "HID Control Point",
    "00002a4d-0000-1000-8000-00805f9b34fb": "Report",
    "00002a4e-0000-1000-8000-00805f9b34fb": "Protocol Mode",
    "00002a19-0000-1000-8000-00805f9b34fb": "Battery Level",
}

def decode_value(data: bytes) -> str:
    """Try to decode bytes as string, fallback to hex."""
    try:
        s = data.decode("utf-8").strip("\x00")
        if s.isprintable() and len(s) > 0:
            return f"'{s}'"
    except:
        pass
    return data.hex()

async def scan_for_target(timeout=15.0) -> BLEDevice | None:
    print(f"[{datetime.now():%H:%M:%S}] Scanning for {TARGET_UUID}...")
    found = None

    def detection_callback(device, advertisement_data):
        nonlocal found
        if str(device.address).upper() == TARGET_UUID.upper():
            print(f"  ✓ Found: {device.address} name={device.name!r} rssi={advertisement_data.rssi}")
            mfr = advertisement_data.manufacturer_data
            if mfr:
                for cid, data in mfr.items():
                    print(f"    Manufacturer data: company_id=0x{cid:04X} data={data.hex()}")
            found = device

    scanner = BleakScanner(detection_callback=detection_callback)
    await scanner.start()
    deadline = asyncio.get_event_loop().time() + timeout
    while found is None and asyncio.get_event_loop().time() < deadline:
        await asyncio.sleep(0.2)
    await scanner.stop()
    return found

async def characterize(client: BleakClient):
    result = {
        "address": TARGET_UUID,
        "connected": True,
        "timestamp": datetime.now().isoformat(),
        "services": []
    }

    print(f"\n[{datetime.now():%H:%M:%S}] Connected! Enumerating services...")

    for service in client.services:
        svc_name = KNOWN_SERVICES.get(service.uuid.lower(), "Unknown")
        print(f"\n  Service: {service.uuid}")
        print(f"    Name: {svc_name}")

        svc_entry = {
            "uuid": service.uuid,
            "name": svc_name,
            "characteristics": []
        }

        for char in service.characteristics:
            char_name = KNOWN_CHARS.get(char.uuid.lower(), "Unknown")
            props = list(char.properties)

            char_entry = {
                "uuid": char.uuid,
                "name": char_name,
                "properties": props,
                "value": None,
                "value_hex": None
            }

            print(f"    Char: {char.uuid} [{', '.join(props)}] — {char_name}")

            if "read" in props:
                try:
                    val = await client.read_gatt_char(char.uuid)
                    decoded = decode_value(val)
                    char_entry["value"] = decoded
                    char_entry["value_hex"] = val.hex()
                    print(f"      Value: {decoded}  ({val.hex()})")
                except Exception as e:
                    print(f"      Read error: {e}")
                    char_entry["value"] = f"ERROR: {e}"

            svc_entry["characteristics"].append(char_entry)

        result["services"].append(svc_entry)

    return result

async def main():
    device = await scan_for_target(timeout=20)
    if not device:
        print(f"\n✗ Device {TARGET_UUID} not found in scan. Is it powered on?")
        return

    print(f"\n[{datetime.now():%H:%M:%S}] Connecting...")

    try:
        async with BleakClient(device, timeout=20.0) as client:
            result = await characterize(client)

            # Save results
            out_path = "ble-cricut-gatt.json"
            with open(out_path, "w") as f:
                json.dump(result, f, indent=2)
            print(f"\n✓ Results saved to {out_path}")

            # Summary
            total_chars = sum(len(s["characteristics"]) for s in result["services"])
            print(f"\nSummary: {len(result['services'])} services, {total_chars} characteristics")

    except Exception as e:
        print(f"\n✗ Connection failed: {type(e).__name__}: {e}")
        print("\nTips:")
        print("  - Open Cricut Design Space on your phone")
        print("  - Or turn the Cricut off and back on")
        print("  - The device may only accept one connection at a time")

if __name__ == "__main__":
    asyncio.run(main())
