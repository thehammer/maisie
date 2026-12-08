#!/usr/bin/env python3
"""
Connect to SleepNumber/SelectCo BLE devices and enumerate services/characteristics.
Scans first to find current UUIDs (macOS reassigns these), then connects.
"""

import asyncio
from bleak import BleakScanner, BleakClient
from bleak.backends.device import BLEDevice
from bleak.backends.scanner import AdvertisementData

SELECTCO_COMPANY_ID = 0x4E53

async def find_selectco_devices(duration=15) -> list[BLEDevice]:
    found = []
    def on_device(device: BLEDevice, adv: AdvertisementData):
        if SELECTCO_COMPANY_ID in adv.manufacturer_data:
            if device not in found:
                print(f"  Found: {device.address} [{device.name or 'unnamed'}] {adv.rssi} dBm  payload={adv.manufacturer_data[SELECTCO_COMPANY_ID].hex()}")
                found.append(device)

    print(f"Scanning for SelectCo/SleepNumber devices ({duration}s)...")
    scanner = BleakScanner(detection_callback=on_device)
    await scanner.start()
    await asyncio.sleep(duration)
    await scanner.stop()
    return found

async def enumerate_device(device: BLEDevice):
    print(f"\n{'='*60}")
    print(f"Connecting to {device.address} [{device.name or 'unnamed'}]...")

    try:
        async with BleakClient(device, timeout=15.0) as client:
            print(f"Connected. MTU: {client.mtu_size}")

            for service in client.services:
                print(f"\n  Service: {service.uuid}")
                print(f"    Description: {service.description or 'unknown'}")

                for char in service.characteristics:
                    props = ", ".join(char.properties)
                    print(f"\n    Char: {char.uuid}")
                    print(f"      Description: {char.description or 'unknown'}")
                    print(f"      Properties:  {props}")

                    # Try to read readable characteristics
                    if "read" in char.properties:
                        try:
                            val = await client.read_gatt_char(char.uuid)
                            print(f"      Value (hex): {val.hex()}")
                            # Also try to decode as string if it looks printable
                            try:
                                decoded = val.decode("utf-8").strip()
                                if decoded.isprintable() and decoded:
                                    print(f"      Value (str): {decoded}")
                            except:
                                pass
                            # Try to decode as int if short
                            if len(val) <= 4:
                                print(f"      Value (int): {int.from_bytes(val, 'little')}")
                        except Exception as e:
                            print(f"      Read error: {e}")

                    for desc in char.descriptors:
                        print(f"      Descriptor: {desc.uuid} — {desc.description or ''}")

    except Exception as e:
        print(f"  Connection failed: {e}")

async def main():
    devices = await find_selectco_devices()

    if not devices:
        print("No SelectCo devices found.")
        return

    print(f"\nFound {len(devices)} device(s). Enumerating...")

    for device in devices:
        await enumerate_device(device)
        await asyncio.sleep(2)  # Brief pause between connections

asyncio.run(main())
