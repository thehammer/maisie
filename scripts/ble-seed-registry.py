#!/usr/bin/env python3
"""
Seed the Maisie BLE device registry from the monitor state snapshot.

Reads ble-monitor-state.json and publishes discovery events to MQTT so the
agent's BLE registry populates from the existing snapshot. Run once; after
that the live gateway keeps the registry updated.

Usage:
    python3 ble-seed-registry.py [--host mqtt-host] [--port 1883]
"""

import argparse
import json
import time
import sys
import os
from datetime import datetime

import paho.mqtt.client as mqtt

# ── manual device classification ──────────────────────────────────────────────
# Entries here override/augment the auto-claim rules for specific UUIDs.
# Keys are CoreBluetooth UUIDs as they appear in the monitor state.
MANUAL_LABELS = {
    # SleepNumber
    "6BD542DD-D1BF-EFF9-8CD1-3084E299D488": {"label": "SleepNumber Side A",  "room": "Master Bedroom", "protocol": "sleepnumber", "ownership": "home"},
    "B741F13E-7378-0C94-FE8C-7BB62EDD3EEB": {"label": "SleepNumber Side B",  "room": "Master Bedroom", "protocol": "sleepnumber", "ownership": "home"},
    "D6195709-BBF7-AC46-D75A-A05E75EB7A21": {"label": "SleepNumber Foundation", "room": "Master Bedroom", "protocol": "sleepnumber", "ownership": "home"},

    # Govee H805C light strips
    "47433419-7CD5-BDA4-3E86-2D5B98F41871": {"label": "Govee Strip 1",  "room": "Exterior", "protocol": "govee", "ownership": "home"},
    "A20F6621-9117-ABD3-E3F8-8DBC3C59C207": {"label": "Govee Strip 2",  "room": "Exterior", "protocol": "govee", "ownership": "home"},
    "BBFDD41C-04B3-C0F9-21EA-5BB7B0F244BF": {"label": "Govee Strip 3",  "room": "Exterior", "protocol": "govee", "ownership": "home"},
    # Govee H706C controller
    "FA766D94-4E58-55B7-8656-17E4A1312290": {"label": "Govee Controller", "room": "Exterior", "protocol": "govee", "ownership": "home"},
    # Govee H5080 (smart plug or lamp)
    "0572A892-ACFA-1F78-0050-43CB2FE5A5ED": {"label": "Govee H5080",    "room": None,       "protocol": "govee", "ownership": "home"},

    # Cricut
    "8C6673BA-5BBC-3F4A-9CDC-A445BAC3FFDB": {"label": "Cricut Maker",   "room": "Office",   "protocol": None,    "ownership": "home"},

    # Printers
    "E2F8F5CD-88F2-7FDA-A79B-C93B95A0711F": {"label": "HP DeskJet 2800",        "room": "Office", "protocol": None, "ownership": "home"},
    "CB1E8099-F0EB-343B-EAAA-CEC602B60420": {"label": "HP OfficeJet Pro 8030",  "room": "Office", "protocol": None, "ownership": "home"},

    # Baby monitor
    "FFEBD44F-82F4-34D8-0BDA-E2994D638961": {"label": "Baby Monitor", "room": "Nursery", "protocol": None, "ownership": "home"},

    # Hatch
    "4FBA8A06-8F46-3517-FD05-5B5FA5045C49": {"label": "Hiro's Hatch", "room": "Nursery", "protocol": None, "ownership": "home"},

    # HALO
    "822F8A77-2081-3886-2C36-517D1F400FAD": {"label": "HALO Nightlight", "room": None, "protocol": None, "ownership": "home"},

    # Sonos
    "A8C6D592-9E41-9345-3CDF-B8BEC0D3D548": {"label": "Cinema 1200 – Gathering Room", "room": "Gathering Room", "protocol": None, "ownership": "home"},

    # Samsung TVs
    "B58DCF88-0E4A-221A-4F04-0A820A3884EC": {"label": "Zelda's TV",          "room": "Kids Room",     "protocol": None, "ownership": "home"},
    "2E3024CA-DE7C-E1B0-DC38-814BC44BA4AD": {"label": "77\" OLED",            "room": "Gathering Room", "protocol": None, "ownership": "home"},
    "21993D48-95C7-3381-079A-D9B7689BC8E2": {"label": "Samsung 8 Series 75\"","room": "Living Room",   "protocol": None, "ownership": "home"},
    "10C754B3-53D9-4583-63BD-A70B553F07CE": {"label": "Samsung Q8BAA 75\"",   "room": "Master Bedroom", "protocol": None, "ownership": "home"},
    "5FE64237-92C5-DE08-4183-4D5985B6A426": {"label": "Samsung 7 Series 75\"","room": "Bedroom",       "protocol": None, "ownership": "home"},
    "5E9CF712-BF4C-7191-D558-3803D583ED50": {"label": "Samsung 7 Series 65\"","room": "Bedroom",       "protocol": None, "ownership": "home"},

    # Samsung fridge
    "FDE249E0-B348-62A9-C623-67299217459D": {"label": "Samsung Fridge", "room": "Kitchen", "protocol": None, "ownership": "home"},

    # Apple devices — Hammer's
    "DF7D58D5-38A2-DA81-15C2-3A52A9DEC4D9": {"label": "Hammer's iPad Pro",    "room": None, "protocol": None, "ownership": "home"},
    "B08A21EF-348A-CA7A-E8A4-B505AC877E9D": {"label": "Hammer's iPhone Pro",  "room": None, "protocol": None, "ownership": "home"},
    "8789A94A-EC4D-69B8-453C-E3E386A2BFBB": {"label": "Hammer's Apple Watch", "room": None, "protocol": None, "ownership": "home"},
    "61EE5CFE-BCEC-565B-B1AB-3931C589480F": {"label": "Hammer's AirPods Max", "room": None, "protocol": None, "ownership": "home"},
    "A166EB92-7D08-06F0-9280-A341D472626E": {"label": "Hammer's AirPods Max (2)", "room": None, "protocol": None, "ownership": "home"},
    "4CE13778-F88C-F2FB-BA01-7A1FBE8659F2": {"label": "Hammer's AirPods",     "room": None, "protocol": None, "ownership": "home"},
    "5F379693-F678-196E-BE88-7765BF772DA1": {"label": "Black Clip",           "room": None, "protocol": None, "ownership": "home"},
    "A28A5002-ACA1-68E6-649F-0B210FD7D1BB": {"label": "S1 AirTag",            "room": None, "protocol": None, "ownership": "home"},

    # HomePods / Apple Audio
    "469D0A0F-C070-5F0B-49C6-790FC2E85EE4": {"label": "HomePod (Loft)",  "room": "Loft",  "protocol": None, "ownership": "home"},
    "1E1F118A-091F-9276-155A-E14788760271": {"label": "HomePod (Front)",  "room": "Entry", "protocol": None, "ownership": "home"},
    "836051F4-AAB0-70C0-98AE-E92284CD5A39": {"label": "HomePod (Front2)", "room": "Entry", "protocol": None, "ownership": "home"},

    # BLE Mesh network
    "3B7EEE46-1B90-29C0-749A-0B088C192326": {"label": "Mesh Node A", "room": None, "protocol": "sigmesh", "ownership": "home"},
    "00FF4485-AF1C-C644-BDBE-FEC2D8923AAB": {"label": "Mesh Node B", "room": None, "protocol": "sigmesh", "ownership": "home"},
    "C7494CBF-F3CB-2081-3777-9EACA91DC618": {"label": "Mesh Node C", "room": None, "protocol": "sigmesh", "ownership": "home"},
    "8989507B-2572-59D4-DB23-DE9763BBFAA7": {"label": "Mesh Node D", "room": None, "protocol": "sigmesh", "ownership": "home"},

    # LED controller
    "5E7EA430-1437-D1DC-7444-F1A601856C82": {"label": "LED Controller (ELK-BLEDOM)", "room": None, "protocol": None, "ownership": "home"},

    # T-1C6D — unidentified, persistent (87.8%)
    "430B1B52-9C0A-A931-E77B-2772E52A0AB4": {"label": "T-1C6D (unidentified)", "room": None, "protocol": None, "ownership": "home"},

    # PR BT DE2F — persistent (66.2%)
    "D61DB8D3-92CC-18AD-B60B-849FD9A12372": {"label": "PR BT DE2F (unidentified)", "room": None, "protocol": None, "ownership": "home"},

    # ZT serial — persistent (70.8%)
    "5D0EB1D8-2B5B-5E34-AA31-046A300AA387": {"label": "ZT Device", "room": None, "protocol": None, "ownership": "home"},

    # Chromecast / Google
    "9C8151CC-7274-5978-E7D6-446B7386DBC0": {"label": "Chromecast/Google", "room": None, "protocol": None, "ownership": "home"},

    # Keys
    "2E21DED7-4B74-BC4E-591C-2490BEBFA0CF": {"label": "Jason's Keys (AirTag?)", "room": None, "protocol": None, "ownership": "home"},

    # Persistent unlabeled home devices — need GATT investigation
    "4879DF64-7221-9864-84C1-0C2250F0E363": {"label": "0x20C6 — unidentified (91.5%)", "room": None, "protocol": None, "ownership": "home"},
    "24CC0B90-D5A0-1D99-D1A4-FD9312C9F9BD": {"label": "0x82A8 — unidentified (62.4%)", "room": None, "protocol": None, "ownership": "home"},
    "B8710111-D3FF-72E5-B55F-D97C8BEFE7D7": {"label": "0x4C00 — unidentified (52.2%)", "room": None, "protocol": None, "ownership": "home"},
    "693C1D26-2919-7BD3-411B-6622F2F405E6": {"label": "0x0065 — unidentified HP/Cricut (41.5%)", "room": None, "protocol": None, "ownership": "home"},
    "C0BD8876-E3ED-C935-3538-D0AFFBEC5B00": {"label": "Apple — unidentified (38%)",    "room": None, "protocol": None, "ownership": "home"},
    "85125E42-BC1E-11B6-8CE0-F6CAC5181803": {"label": "Google — unidentified (27%)",   "room": None, "protocol": None, "ownership": "home"},
    # Withings scale? Serial-number-style name, ~23% presence (active during weigh-ins)
    "412F75CB-35D8-D4FA-0836-A9F5BE644B0D": {"label": "AL0010A1 — possible Withings scale", "room": None, "protocol": None, "ownership": "home"},
    # VenusOS (Victron Energy GX device) — unknown ownership, could be neighbor
    "1DA6E5FA-98F6-EDAB-77D5-56F30A7B1B32": {"label": "Venus/VenusOS (Victron?)",      "room": None, "protocol": None, "ownership": "unknown"},

    # Other home Apple devices
    "BE320CB9-E5B8-D8F4-5464-8440972FF7C9": {"label": "Tonka (Apple device)",   "room": None, "protocol": None, "ownership": "home"},
    "FF6EBC6A-E0BC-81B2-021A-E4C5B1B95784": {"label": "Lavender Clip (AirTag?)", "room": None, "protocol": None, "ownership": "home"},
    "B3E63CAC-EBAF-2E96-AF67-F1FFC0F89967": {"label": "Hammer's AirPods (alt)", "room": None, "protocol": None, "ownership": "home"},
    # 100% persistent unnamed Apple — always on, probably Apple TV or AirPort
    "57E7B96C-7B97-9C73-5168-B4068B3EE2DA": {"label": "Apple Device (24/7, unnamed)", "room": None, "protocol": None, "ownership": "home"},
    "2D78783E-2AE7-35DC-525E-4A0E9F3A0175": {"label": "Apple Device (unnamed A)",    "room": None, "protocol": None, "ownership": "home"},
    "F6AD094A-2267-168A-CE0F-C9DC455D4407": {"label": "Apple Device (unnamed B)",    "room": None, "protocol": None, "ownership": "home"},
    # GS-6A6EAE — Apple company, very persistent, could be AirPlay speaker or AirPort
    "E25ADBBD-8415-F14D-93ED-55E0414C2893": {"label": "GS-6A6EAE (Apple, unidentified)", "room": None, "protocol": None, "ownership": "home"},

    # Samsung TVs (lower persistence — sometimes off)
    "DCEAD7A4-832E-086B-03F5-7CE02A7FAE7D": {"label": "Samsung Q60 75\"", "room": "Bedroom", "protocol": None, "ownership": "home"},

    # Kids room smart display
    "C4ECE909-E47A-2A62-727B-659A68FC5BF0": {"label": "Kids Room Display", "room": "Kids Room", "protocol": None, "ownership": "home"},
}

# Known company name/ID mappings from the monitor
COMPANY_ID_MAP = {
    "0x0065": 0x0065,  # HP / Cricut
    "0x0434": 0x0434,  # Hatch
    "0x0609": 0x0609,  # SigMesh?
    "0x05D6": 0x05D6,
    "0x2396": 0x2396,
    "0x5692": 0x5692,
    "0x3231": 0x3231,  # ELK-BLEDOM
    "0x20C6": 0x20C6,
    "0x8802": 0x8802,  # ihoment/Govee
    "0x8843": 0x8843,  # Govee
    "0x82A8": 0x82A8,
    "0x4C00": 0x4C00,
    "0x950C": 0x950C,
    "0x0000": 0x0000,
    "0x07fa": 0x07fa,
    "0x0211": 0x0211,
    "SelectComf": None,  # will use string match → SleepNumber
    "Unknown-07": None,
}

COMPANY_NAME_MAP = {
    "Apple": "Apple",
    "Samsung": "Samsung",
    "Govee": "Govee",
    "Sonos": "Sonos",
    "HALO": "HALO Home",
    "SelectComf": "Select Comfort (SleepNumber)",
    "0x0065": "HP / Cricut",
    "0x0434": "Hatch Labs",
    "0x3231": "ELK-BLEDOM",
    "0x8802": "ihoment / Govee",
    "0x8843": "Govee",
    "0x950C": "Apple (HomePod)",
    "Google": "Google",
}


def parse_company(company_str):
    """Return (company_id: int|None, company_name: str|None)"""
    if not company_str:
        return None, None
    cid = COMPANY_ID_MAP.get(company_str)
    cname = COMPANY_NAME_MAP.get(company_str, company_str if not company_str.startswith("0x") else None)
    if company_str.startswith("0x"):
        try:
            cid = int(company_str, 16)
        except ValueError:
            pass
    return cid, cname


def main():
    parser = argparse.ArgumentParser(description="Seed BLE device registry from monitor snapshot")
    parser.add_argument("--host", default=os.environ.get("MQTT_HOST", "localhost"), help="MQTT broker host")
    parser.add_argument("--port", type=int, default=int(os.environ.get("MQTT_PORT", "1883")), help="MQTT broker port")
    parser.add_argument("--state", default="ble-monitor-state.json", help="Monitor state file")
    parser.add_argument("--min-persistence", type=float, default=0.10, help="Min persistence to seed (0-1)")
    parser.add_argument("--dry-run", action="store_true", help="Print events without publishing")
    parser.add_argument("--api", default=os.environ.get("MAISIE_API", "http://localhost:3001"), help="Maisie API URL for label updates")
    args = parser.parse_args()

    with open(args.state) as f:
        state = json.load(f)

    total_scans = state.get("__scan_count__", 1)

    # Filter and sort
    devices = []
    for uuid, d in state.items():
        if not isinstance(d, dict):
            continue
        seen = d.get("seen_count", 0)
        persistence = seen / total_scans
        if persistence < args.min_persistence:
            continue
        devices.append((persistence, uuid, d))

    devices.sort(reverse=True)
    print(f"Found {len(devices)} devices with ≥{args.min_persistence*100:.0f}% persistence (out of {len(state)-1} total)")

    if not args.dry_run:
        client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id="ble-seeder")
        client.connect(args.host, args.port, keepalive=60)
        client.loop_start()
        print(f"Connected to MQTT at {args.host}:{args.port}")

    published = 0
    for persistence, uuid, d in devices:
        company_str = d.get("company") or ""
        company_id, company_name = parse_company(str(company_str))

        # Special case: "SelectComf" → SleepNumber
        if company_str == "SelectComf":
            company_name = "Select Comfort (SleepNumber)"

        manual = MANUAL_LABELS.get(uuid, {})

        payload = {
            "mac": uuid,
            "name": d.get("name") or None,
            "companyId": company_id,
            "companyName": company_name,
            "rssi": d.get("avg_rssi", -90),
            "persistence": round(persistence, 4),
            "seenCount": d.get("seen_count", 0),
            "totalScans": total_scans,
            "serviceUuids": [],
            "gatewayNode": "mac-seed",
            "firstSeen": d.get("first_seen", datetime.now().isoformat()),
            "lastSeen": d.get("last_seen", datetime.now().isoformat()),
            # Extended fields (registry stores these separately but we include for visibility)
            "_label": manual.get("label"),
            "_room": manual.get("room"),
            "_protocol": manual.get("protocol"),
            "_ownership": manual.get("ownership", "home" if persistence >= 0.25 else "unknown"),
        }

        label = manual.get("label") or d.get("name") or (f"0x{company_id:04X}" if company_id else uuid[:8])
        status = "✓" if manual else "?"
        print(f"  {status} {persistence*100:5.1f}%  {uuid[:8]}  {label}")

        if not args.dry_run:
            client.publish(
                "home/ble/devices/discovered",
                json.dumps(payload),
                qos=0,
            )
            published += 1
            time.sleep(0.05)  # don't flood

    if not args.dry_run:
        time.sleep(2)  # let registry process events
        client.loop_stop()
        client.disconnect()
        print(f"\n✓ Published {published} discovery events to home/ble/devices/discovered")

        # Apply manual labels via HTTP API
        api_url = os.environ.get("MAISIE_API", "http://localhost:3001")
        labeled = 0
        try:
            import urllib.request, urllib.error
            for uuid, manual in MANUAL_LABELS.items():
                body = json.dumps({
                    "ownership": manual.get("ownership", "home"),
                    "label": manual.get("label"),
                    "room": manual.get("room"),
                    "protocol": manual.get("protocol"),
                }).encode()
                req = urllib.request.Request(
                    f"{api_url}/api/ble/devices/{uuid}/claim",
                    data=body,
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                try:
                    with urllib.request.urlopen(req, timeout=5) as resp:
                        if resp.status in (200, 201):
                            labeled += 1
                except urllib.error.HTTPError as e:
                    if e.code != 404:  # 404 = device not in registry yet (seeder may not have run)
                        print(f"  ⚠ Label update failed for {uuid[:8]}: HTTP {e.code}")
                except Exception as e:
                    print(f"  ⚠ Label update error for {uuid[:8]}: {e}")
            print(f"✓ Applied manual labels to {labeled}/{len(MANUAL_LABELS)} devices via API")
        except Exception as e:
            print(f"⚠ HTTP label pass failed: {e}")
            print("  (Run again once the agent is running, or apply labels via /api/ble/devices)")
    else:
        print(f"\n(dry run — {len(devices)} events would be published)")


if __name__ == "__main__":
    main()
