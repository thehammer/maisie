#!/usr/bin/env python3
"""Turn underbed light on/off for a SleepNumber bed."""

import asyncio
import struct
import sys
from bleak import BleakScanner, BleakClient
from bleak.backends.device import BLEDevice
from bleak.backends.scanner import AdvertisementData

SELECTCO_COMPANY_ID = 0x4E53
MCR_TX = "ffffd1fd-388d-938b-344a-939d1f6efee1"
MCR_RX = "ffffd1fd-388d-938b-344a-939d1f6efee2"
SYNC = bytes([0x16, 0x16])

MCR_CMD_PUMP       = 0x02
MCR_CMD_FOUNDATION = 0x42
MCR_STATUS_PUMP    = 0x02
MCR_STATUS_FOUNDATION = 0x42
MCR_FUNC_INIT      = 0
MCR_FUNC_READ      = 18
MCR_FUNC_OUTLET    = 19         # write underbed light
MCR_FUNC_OUTLET_READ = 20       # read underbed light state
OUTLET_UNDERBED    = 3          # side=3 = underbed light outlet


def mcr_crc(data: bytes) -> int:
    s, r = 0, 0
    for b in data:
        s += b
        r += s
    return r & 0xFFFF


def build_mcr(cmd, sub, status, func, side, payload=b"") -> bytes:
    header = bytes([
        cmd, 0x00, 0x00,
        (sub >> 8) & 0xFF, sub & 0xFF,
        status, 0x00, 0x00,
        func,
        (side << 4) | (len(payload) & 0x0F),
    ])
    body = header + payload
    crc = mcr_crc(body)
    return SYNC + body + struct.pack(">H", crc)


def mac_to_addr(mac: str) -> int:
    parts = mac.split(":")
    return (int(parts[-2], 16) << 8) | int(parts[-1], 16)


async def find_selectco(duration=15) -> list[BLEDevice]:
    found = []
    def cb(device, adv):
        if SELECTCO_COMPANY_ID in adv.manufacturer_data and device not in found:
            found.append(device)
    s = BleakScanner(detection_callback=cb)
    await s.start(); await asyncio.sleep(duration); await s.stop()
    return found


async def set_light(device: BLEDevice, on: bool):
    mac = device.name or ""
    bed_addr = mac_to_addr(mac) if ":" in mac else 0x0000
    mode = 1 if on else 0
    print(f"Bed: [{mac}]  MCR: 0x{bed_addr:04X}  Light → {'ON' if on else 'OFF'}")

    notifications = []
    def on_notify(_, data): notifications.append(bytes(data))

    async with BleakClient(device, timeout=15.0) as client:
        await client.start_notify(MCR_TX, on_notify)

        # Init handshake
        await client.write_gatt_char(MCR_RX,
            build_mcr(MCR_CMD_PUMP, 0x0000, MCR_STATUS_PUMP, MCR_FUNC_INIT, 0, bytes(8)),
            response=False)
        await asyncio.sleep(1.0)

        # Read current light state first
        notifications.clear()
        await client.write_gatt_char(MCR_RX,
            build_mcr(MCR_CMD_FOUNDATION, bed_addr, MCR_STATUS_FOUNDATION,
                      MCR_FUNC_OUTLET_READ, OUTLET_UNDERBED),
            response=False)
        await asyncio.sleep(1.0)
        for n in notifications:
            if len(n) >= 13 and (n[10] & 0x7F) == MCR_FUNC_OUTLET_READ:
                print(f"  Current light state: {'ON' if n[12] != 0 else 'OFF'}")

        # Set light
        notifications.clear()
        await client.write_gatt_char(MCR_RX,
            build_mcr(MCR_CMD_FOUNDATION, bed_addr, MCR_STATUS_FOUNDATION,
                      MCR_FUNC_OUTLET, OUTLET_UNDERBED, bytes([mode, 0, 0])),
            response=False)
        await asyncio.sleep(1.0)
        print(f"  Command sent. Response: {notifications[-1].hex() if notifications else 'none'}")

        # Verify
        notifications.clear()
        await client.write_gatt_char(MCR_RX,
            build_mcr(MCR_CMD_FOUNDATION, bed_addr, MCR_STATUS_FOUNDATION,
                      MCR_FUNC_OUTLET_READ, OUTLET_UNDERBED),
            response=False)
        await asyncio.sleep(1.0)
        for n in notifications:
            if len(n) >= 13 and (n[10] & 0x7F) == MCR_FUNC_OUTLET_READ:
                print(f"  Verified light state: {'ON' if n[12] != 0 else 'OFF'}")

        await client.stop_notify(MCR_TX)


async def main():
    on = "--off" not in sys.argv
    target_mac = "cc:04:b4:01:33:45"  # guest room queen

    print(f"Scanning for guest room bed ({target_mac})...")
    devices = await find_selectco(15)
    bed = next((d for d in devices if (d.name or "").lower() == target_mac), None)

    if not bed:
        print(f"Bed not found. Found: {[d.name for d in devices]}")
        return

    await set_light(bed, on)


asyncio.run(main())
