#!/usr/bin/env python3
"""
Query SleepNumber bed status via BLE MCR protocol.
Reads current sleep number for both sides.
"""

import asyncio
import struct
from bleak import BleakScanner, BleakClient
from bleak.backends.device import BLEDevice
from bleak.backends.scanner import AdvertisementData

SELECTCO_COMPANY_ID = 0x4E53
MCR_SERVICE = "ffffd1fd-388d-938b-344a-939d1f6efee0"
MCR_TX = "ffffd1fd-388d-938b-344a-939d1f6efee1"  # notify (bed → us)
MCR_RX = "ffffd1fd-388d-938b-344a-939d1f6efee2"  # write (us → bed)

SYNC = bytes([0x16, 0x16])


def mcr_crc(data: bytes) -> int:
    """Fletcher-style CRC over header + payload."""
    s, r = 0, 0
    for b in data:
        s += b
        r += s
    return r & 0xFFFF


def build_mcr(cmd: int, target: int, sub: int, status: int, func: int,
              side: int, payload: bytes = b"") -> bytes:
    header = bytes([
        cmd,
        (target >> 8) & 0xFF, target & 0xFF,
        (sub >> 8) & 0xFF,    sub & 0xFF,
        status,
        0x00, 0x00,            # echo (0 for requests)
        func,
        (side << 4) | (len(payload) & 0x0F),
    ])
    body = header + payload
    crc = mcr_crc(body)
    return SYNC + body + bytes([(crc >> 8) & 0xFF, crc & 0xFF])


def mac_to_addr(mac: str) -> int:
    """Last 2 bytes of MAC → MCR address. e.g. cc:04:b4:01:33:45 → 0x3345"""
    parts = mac.split(":")
    return (int(parts[-2], 16) << 8) | int(parts[-1], 16)


async def find_selectco_devices(duration=15) -> list[BLEDevice]:
    found = []
    def on_device(device: BLEDevice, adv: AdvertisementData):
        if SELECTCO_COMPANY_ID in adv.manufacturer_data and device not in found:
            found.append(device)
    scanner = BleakScanner(detection_callback=on_device)
    await scanner.start()
    await asyncio.sleep(duration)
    await scanner.stop()
    return found


async def query_bed(device: BLEDevice):
    mac = device.name or ""
    bed_addr = mac_to_addr(mac) if ":" in mac else 0x0000
    print(f"\nBed: {device.address} [{mac}]  MCR addr: 0x{bed_addr:04X}")

    responses = []
    handshake_done = asyncio.Event()
    status_done = asyncio.Event()

    def on_notify(_, data: bytearray):
        responses.append(bytes(data))

    async with BleakClient(device, timeout=15.0) as client:
        await client.start_notify(MCR_TX, on_notify)

        # Step 1: Init handshake
        init = build_mcr(cmd=0x02, target=0x0000, sub=0x0000,
                         status=0x02, func=0, side=0,
                         payload=bytes(8))
        print(f"  → Init:    {init.hex()}")
        await client.write_gatt_char(MCR_RX, init, response=False)
        await asyncio.sleep(1.0)

        if responses:
            print(f"  ← Response: {responses[-1].hex()}")
            # Extract bed address from response if we didn't have the MAC
            if bed_addr == 0x0000 and len(responses[-1]) >= 5:
                bed_addr = (responses[-1][3] << 8) | responses[-1][4]
                print(f"  MCR addr from response: 0x{bed_addr:04X}")
        else:
            print("  ← No init response")

        # Step 2: Read pump status (func=18, side=0x0F = both)
        status_req = build_mcr(cmd=0x02, target=0x0000, sub=bed_addr,
                                status=0x02, func=18, side=0x0F)
        print(f"  → Status:  {status_req.hex()}")
        responses.clear()
        await client.write_gatt_char(MCR_RX, status_req, response=False)
        await asyncio.sleep(1.5)

        if responses:
            raw = responses[-1]
            print(f"  ← Response: {raw.hex()}")
            # Response: [sync x2][header 10 bytes][payload][crc 2 bytes]
            # Payload starts at byte 12, ends 2 before end
            if len(raw) >= 17:
                payload = raw[12:-2]
                print(f"  Payload: {payload.hex()} ({len(payload)} bytes)")
                if len(payload) >= 3:
                    pump_on    = payload[0]
                    left_sn    = payload[1]
                    right_sn   = payload[2]
                    left_pump  = payload[3] if len(payload) > 3 else "?"
                    right_pump = payload[4] if len(payload) > 4 else "?"
                    print(f"\n  ┌─ Pump active:   {bool(pump_on)}")
                    print(f"  ├─ Left  side:    {left_sn} (pumping: {left_pump})")
                    print(f"  └─ Right side:    {right_sn} (pumping: {right_pump})")
                else:
                    print(f"  Payload too short to decode")
            else:
                print(f"  Response too short ({len(raw)} bytes)")
        else:
            print("  ← No status response")

        await client.stop_notify(MCR_TX)


async def main():
    print("Scanning for SleepNumber beds (15s)...")
    devices = await find_selectco_devices(15)

    if not devices:
        print("No beds found.")
        return

    print(f"Found {len(devices)} bed(s).")
    for device in devices:
        await query_bed(device)
        await asyncio.sleep(2)


asyncio.run(main())
