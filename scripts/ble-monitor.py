#!/usr/bin/env python3
"""
Maisie BLE monitor — continuous scanning to identify home vs neighbor devices.
Tracks persistence (how often each device appears) over time.
Saves state to JSON so it survives restarts.
"""

import asyncio
import json
import signal
import sys
import time
from datetime import datetime
from pathlib import Path
from bleak import BleakScanner
from bleak.backends.device import BLEDevice
from bleak.backends.scanner import AdvertisementData

COMPANY_IDS = {
    0x004C: "Apple",
    0x0006: "Microsoft",
    0x0075: "Samsung",
    0x00E0: "Google",
    0x0059: "Nordic Semiconductor",
    0x02E5: "Espressif",
    0x4E53: "SelectComfort/SleepNumber",
    0x0499: "Ruuvi",
    0x02AA: "Tile",
    0x07FA: "Sonos",
    0x0CFA: "HALO",
    0x8843: "Govee",
    0x8803: "Govee",
    0x0792: "Unknown-0792",
    0x2502: "Unknown-2502",
    0x012D: "Garmin",
}

STATE_FILE = Path(__file__).parent / "ble-monitor-state.json"
SCAN_INTERVAL = 30   # seconds between scans
SCAN_DURATION = 15   # seconds per scan

running = True


def load_state() -> dict:
    if STATE_FILE.exists():
        try:
            return json.loads(STATE_FILE.read_text())
        except Exception:
            pass
    return {}


def save_state(state: dict):
    STATE_FILE.write_text(json.dumps(state, indent=2))


def company_name(mfr_data: dict) -> str:
    for cid, _ in mfr_data.items():
        name = COMPANY_IDS.get(cid)
        if name:
            return name
    if mfr_data:
        cid = next(iter(mfr_data))
        return f"0x{cid:04X}"
    return ""


def signal_handler(sig, frame):
    global running
    print("\nStopping monitor...")
    running = False


async def run_scan(duration: int) -> dict[str, dict]:
    """Run one scan pass, return dict of addr → device info."""
    found = {}

    def on_device(device: BLEDevice, adv: AdvertisementData):
        addr = device.address
        name = device.name or adv.local_name or ""
        found[addr] = {
            "name": name,
            "rssi": adv.rssi,
            "company": company_name(adv.manufacturer_data),
            "services": len(adv.service_uuids),
        }

    scanner = BleakScanner(detection_callback=on_device)
    await scanner.start()
    await asyncio.sleep(duration)
    await scanner.stop()
    return found


def print_report(state: dict, scan_count: int):
    """Print current persistence report sorted by appearance rate."""
    print(f"\n{'='*70}")
    print(f"BLE Monitor Report — {datetime.now().strftime('%H:%M:%S')} — {scan_count} scans")
    print(f"{'='*70}")
    print(f"{'Seen%':>5}  {'Count':>5}  {'RSSI':>5}  {'Company':<22}  Name")
    print(f"{'-'*70}")

    entries = []
    for addr, d in state.items():
        pct = (d["seen_count"] / scan_count) * 100
        entries.append((pct, d["avg_rssi"], addr, d))

    # Group by likely ownership
    home     = [(p, r, a, d) for p, r, a, d in entries if p >= 50]
    maybe    = [(p, r, a, d) for p, r, a, d in entries if 15 <= p < 50]
    neighbor = [(p, r, a, d) for p, r, a, d in entries if p < 15]

    for label, group in [("HOME (≥50%)", home), ("MAYBE (15-50%)", maybe), ("NEIGHBOR (<15%)", neighbor)]:
        if not group:
            continue
        print(f"\n  ── {label} ──")
        for pct, avg_rssi, addr, d in sorted(group, reverse=True):
            name = d.get("name") or ""
            company = d.get("company") or ""
            label_str = name or company or addr
            print(f"  {pct:4.0f}%  {d['seen_count']:>5}  {avg_rssi:>4.0f}  {company:<22}  {name}")

    print(f"\n  Total: {len(state)} unique devices across {scan_count} scans")
    print(f"  Home: {len(home)}  Maybe: {len(maybe)}  Neighbor: {len(neighbor)}")


async def monitor():
    global running
    signal.signal(signal.SIGINT, signal_handler)
    signal.signal(signal.SIGTERM, signal_handler)

    state = load_state()
    scan_count = state.pop("__scan_count__", 0)

    print(f"BLE Monitor starting — scan every {SCAN_INTERVAL}s for {SCAN_DURATION}s")
    print(f"Loaded {len(state)} known devices from previous runs ({scan_count} prior scans)")
    print("Ctrl+C to stop\n")

    while running:
        scan_start = time.time()
        print(f"[{datetime.now().strftime('%H:%M:%S')}] Scanning...", end=" ", flush=True)

        found = await run_scan(SCAN_DURATION)
        scan_count += 1

        # Update state
        for addr, info in found.items():
            if addr not in state:
                state[addr] = {
                    "name": info["name"],
                    "company": info["company"],
                    "seen_count": 0,
                    "rssi_samples": [],
                    "avg_rssi": 0,
                    "first_seen": datetime.now().isoformat(),
                    "last_seen": None,
                }
            d = state[addr]
            d["seen_count"] += 1
            d["last_seen"] = datetime.now().isoformat()
            if info["name"]: d["name"] = info["name"]
            if info["company"]: d["company"] = info["company"]
            d["rssi_samples"].append(info["rssi"])
            if len(d["rssi_samples"]) > 20:
                d["rssi_samples"] = d["rssi_samples"][-20:]
            d["avg_rssi"] = sum(d["rssi_samples"]) / len(d["rssi_samples"])

        print(f"found {len(found)} devices ({len(state)} total unique)")

        # Save state
        state["__scan_count__"] = scan_count
        save_state(state)
        state.pop("__scan_count__")

        # Print report every 10 scans
        if scan_count % 10 == 0:
            print_report(state, scan_count)

        # Wait for next scan
        elapsed = time.time() - scan_start
        wait = max(0, SCAN_INTERVAL - elapsed)
        if running and wait > 0:
            await asyncio.sleep(wait)

    # Final report
    print_report(state, scan_count)
    state["__scan_count__"] = scan_count
    save_state(state)
    print(f"\nState saved to {STATE_FILE}")


asyncio.run(monitor())
