#!/usr/bin/env python3
"""
GATT survey — connect to all HOME BLE devices and enumerate their services.
Reads device list from ble-monitor-state.json, filters to ≥50% persistence,
then attempts to connect and characterize each one.
"""

import asyncio
import json
import sys
from datetime import datetime
from pathlib import Path
from bleak import BleakScanner, BleakClient
from bleak.backends.device import BLEDevice
from bleak.backends.scanner import AdvertisementData

STATE_FILE = Path(__file__).parent / "ble-monitor-state.json"
RESULTS_FILE = Path(__file__).parent / "ble-gatt-survey.json"
MIN_PERSISTENCE = 0.50
SCAN_DURATION = 20  # seconds to find devices before connecting


def load_home_devices() -> list[dict]:
    """Load devices from monitor state, return those at ≥50% persistence."""
    state = json.loads(STATE_FILE.read_text())
    scan_count = state.pop("__scan_count__", 1)

    home = []
    for addr, d in state.items():
        persistence = d["seen_count"] / scan_count
        if persistence >= MIN_PERSISTENCE:
            home.append({
                "addr": addr,
                "name": d.get("name") or "",
                "company": d.get("company") or "",
                "rssi": round(d.get("avg_rssi", 0)),
                "persistence": round(persistence * 100),
                "seen_count": d["seen_count"],
            })

    # Sort by persistence desc, then RSSI desc
    home.sort(key=lambda x: (-x["persistence"], -x["rssi"]))
    return home


async def scan_for_devices(duration: int) -> dict[str, BLEDevice]:
    """Scan and return a map of address → BLEDevice."""
    found = {}

    def on_device(device: BLEDevice, adv: AdvertisementData):
        found[device.address] = device

    scanner = BleakScanner(detection_callback=on_device)
    await scanner.start()
    await asyncio.sleep(duration)
    await scanner.stop()
    return found


async def enumerate_gatt(device: BLEDevice, timeout: float = 12.0) -> dict:
    """Connect and enumerate all GATT services/characteristics."""
    result = {"services": [], "error": None}

    try:
        async with BleakClient(device, timeout=timeout) as client:
            for service in client.services:
                svc = {
                    "uuid": service.uuid,
                    "description": service.description or "",
                    "characteristics": [],
                }
                for char in service.characteristics:
                    ch = {
                        "uuid": char.uuid,
                        "description": char.description or "",
                        "properties": list(char.properties),
                        "value": None,
                    }
                    if "read" in char.properties:
                        try:
                            val = await asyncio.wait_for(
                                client.read_gatt_char(char.uuid),
                                timeout=5.0
                            )
                            ch["value_hex"] = val.hex()
                            try:
                                decoded = val.decode("utf-8").strip()
                                if decoded.isprintable() and decoded:
                                    ch["value"] = decoded
                            except Exception:
                                pass
                            if len(val) <= 4:
                                ch["value_int"] = int.from_bytes(val, "little")
                        except Exception as e:
                            ch["read_error"] = str(e)

                    svc["characteristics"].append(ch)
                result["services"].append(svc)

    except asyncio.TimeoutError:
        result["error"] = "Connection timed out"
    except Exception as e:
        err = str(e)
        # Classify common errors
        if "pair" in err.lower() or "encrypt" in err.lower() or "auth" in err.lower():
            result["error"] = f"Requires pairing: {err}"
        elif "connect" in err.lower():
            result["error"] = f"Connection refused: {err}"
        else:
            result["error"] = err

    return result


async def main():
    home_devices = load_home_devices()
    print(f"Loaded {len(home_devices)} HOME devices (≥{MIN_PERSISTENCE*100:.0f}% persistence)")
    print()

    # Scan to discover current BLE devices
    print(f"Scanning for {SCAN_DURATION}s to find devices...")
    ble_map = await scan_for_devices(SCAN_DURATION)
    print(f"Found {len(ble_map)} devices in range")
    print()

    # Match home devices to scanned BLE devices
    results = []
    found_count = 0
    for d in home_devices:
        if d["addr"] in ble_map:
            found_count += 1

    print(f"Matched {found_count}/{len(home_devices)} home devices to live BLE")
    print(f"{'='*70}")
    print()

    for i, d in enumerate(home_devices):
        label = d["name"] or d["company"] or d["addr"][:12]
        prefix = f"[{i+1}/{len(home_devices)}]"

        ble_device = ble_map.get(d["addr"])
        if not ble_device:
            print(f"{prefix} {label:30s}  ⏭  Not in range")
            results.append({**d, "gatt": {"services": [], "error": "Not in range during scan"}})
            continue

        print(f"{prefix} {label:30s}  🔗 Connecting...", end=" ", flush=True)

        gatt = await enumerate_gatt(ble_device)

        if gatt["error"]:
            print(f"❌ {gatt['error']}")
        else:
            svc_count = len(gatt["services"])
            char_count = sum(len(s["characteristics"]) for s in gatt["services"])
            print(f"✅ {svc_count} services, {char_count} characteristics")

            # Print service summary
            for svc in gatt["services"]:
                desc = svc["description"] or svc["uuid"]
                chars = len(svc["characteristics"])
                props = set()
                for ch in svc["characteristics"]:
                    props.update(ch["properties"])
                print(f"      └─ {desc} ({chars} chars: {', '.join(sorted(props))})")

                # Print any readable string values
                for ch in svc["characteristics"]:
                    if ch.get("value"):
                        ch_desc = ch["description"] or ch["uuid"][-8:]
                        print(f"           {ch_desc} = \"{ch['value']}\"")

        results.append({**d, "gatt": gatt})

        # Brief pause between connections to be neighborly
        await asyncio.sleep(1.0)

    # Save full results
    RESULTS_FILE.write_text(json.dumps(results, indent=2))

    # Summary
    print(f"\n{'='*70}")
    succeeded = sum(1 for r in results if not r["gatt"]["error"])
    failed = sum(1 for r in results if r["gatt"]["error"])
    print(f"Survey complete: {succeeded} connected, {failed} failed/unavailable")
    print(f"Full results saved to {RESULTS_FILE}")


asyncio.run(main())
