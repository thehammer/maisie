#!/usr/bin/env python3
"""Dump raw manufacturer data for all BLE devices."""

import asyncio
from bleak import BleakScanner
from bleak.backends.device import BLEDevice
from bleak.backends.scanner import AdvertisementData

devices: dict[str, dict] = {}

def on_device(device: BLEDevice, adv: AdvertisementData):
    addr = device.address
    if addr in devices:
        return
    name = device.name or adv.local_name or ""
    mfr = {f"0x{k:04X}": v.hex() for k, v in adv.manufacturer_data.items()}
    svc = {k: v.hex() for k, v in adv.service_data.items()}
    devices[addr] = {"name": name, "rssi": adv.rssi, "mfr": mfr, "svc": svc}

async def scan(duration=20):
    scanner = BleakScanner(detection_callback=on_device)
    await scanner.start()
    await asyncio.sleep(duration)
    await scanner.stop()

    for addr, d in sorted(devices.items(), key=lambda x: x[1]["rssi"], reverse=True):
        if not d["mfr"] and not d["svc"]:
            continue
        name = f" [{d['name']}]" if d['name'] else ""
        print(f"\n{d['rssi']:4} dBm  {addr}{name}")
        for cid, payload in d["mfr"].items():
            print(f"  mfr {cid}: {payload}")
        for uuid, payload in d["svc"].items():
            print(f"  svc {uuid}: {payload}")

asyncio.run(scan(20))
