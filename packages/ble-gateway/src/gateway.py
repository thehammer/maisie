#!/usr/bin/env python3
"""
Maisie BLE Gateway — MQTT-native Bluetooth scanner and device controller.

Discovers BLE devices via continuous scanning, publishes to MQTT,
and executes commands received on MQTT command topics.

Each gateway instance identifies itself by node name (default: hostname).
Multiple nodes can run simultaneously for whole-home coverage.
"""

import asyncio
import json
import os
import platform
import signal
import sys
import time
from datetime import datetime
from pathlib import Path

from bleak import BleakScanner, BleakClient
from bleak.backends.device import BLEDevice
from bleak.backends.scanner import AdvertisementData

import paho.mqtt.client as mqtt

from company_ids import COMPANY_IDS
from protocols import get_protocol_adapter


# ---------- Configuration ----------

MQTT_HOST = os.environ.get("MQTT_HOST", "localhost")
MQTT_PORT = int(os.environ.get("MQTT_PORT", "1883"))
NODE_NAME = os.environ.get("BLE_NODE_NAME", platform.node().split(".")[0].lower())

SCAN_INTERVAL = int(os.environ.get("BLE_SCAN_INTERVAL", "30"))
SCAN_DURATION = int(os.environ.get("BLE_SCAN_DURATION", "15"))

# MQTT topic prefixes
TOPIC_PREFIX = "home/ble"

running = True
scan_count = 0
device_state: dict[str, dict] = {}  # mac → accumulated state
start_time = time.time()


# ---------- MQTT ----------

mqttc = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2)
command_queue: asyncio.Queue = asyncio.Queue()


def on_mqtt_connect(client, userdata, flags, rc, properties=None):
    """Subscribe to command topics for all devices."""
    # Listen for commands addressed to any device via this node
    client.subscribe(f"{TOPIC_PREFIX}/command/+")
    # Listen for scan requests
    client.subscribe(f"{TOPIC_PREFIX}/gateway/{NODE_NAME}/scan")
    print(f"[mqtt] Connected to {MQTT_HOST}:{MQTT_PORT}, subscribed to commands")


def on_mqtt_message(client, userdata, msg):
    """Route incoming MQTT messages to the async command queue."""
    try:
        payload = json.loads(msg.payload.decode())
        topic = msg.topic

        if "/command/" in topic and "/result" not in topic:
            # Device command — extract MAC from topic
            mac_hex = topic.split("/")[-1]
            mac = ":".join(mac_hex[i:i+2] for i in range(0, len(mac_hex), 2))
            payload["_target_mac"] = mac
            # Put into async queue for the event loop to process
            command_queue.put_nowait(payload)
        elif topic.endswith("/scan"):
            # Force an immediate scan
            command_queue.put_nowait({"_action": "scan"})
    except Exception as e:
        print(f"[mqtt] Error processing message: {e}")


def publish(topic: str, payload: dict):
    """Publish a JSON payload to an MQTT topic."""
    mqttc.publish(topic, json.dumps(payload), qos=0, retain=False)


def publish_retained(topic: str, payload: dict):
    """Publish a retained JSON payload."""
    mqttc.publish(topic, json.dumps(payload), qos=0, retain=True)


def publish_gateway_status():
    """Publish this gateway node's status."""
    publish_retained(f"{TOPIC_PREFIX}/gateway/{NODE_NAME}/status", {
        "node": NODE_NAME,
        "scanning": running,
        "scanCount": scan_count,
        "uniqueDevices": len(device_state),
        "uptime": int(time.time() - start_time),
        "timestamp": datetime.now().isoformat(),
    })


# ---------- BLE Scanning ----------

def company_name(mfr_data: dict) -> tuple[int | None, str]:
    """Look up company name from manufacturer data. Returns (company_id, name)."""
    for cid in mfr_data:
        name = COMPANY_IDS.get(cid)
        if name:
            return cid, name
    if mfr_data:
        cid = next(iter(mfr_data))
        return cid, f"0x{cid:04X}"
    return None, ""


async def run_scan(duration: int) -> dict[str, dict]:
    """Run one BLE scan pass. Returns dict of addr → device info."""
    found = {}

    def on_device(device: BLEDevice, adv: AdvertisementData):
        addr = device.address
        name = device.name or adv.local_name or ""
        cid, cname = company_name(adv.manufacturer_data)
        found[addr] = {
            "name": name or None,
            "rssi": adv.rssi,
            "companyId": cid,
            "companyName": cname or None,
            "serviceUuids": list(adv.service_uuids),
            "mfrData": {f"0x{k:04X}": v.hex() for k, v in adv.manufacturer_data.items()},
        }

    scanner = BleakScanner(detection_callback=on_device)
    await scanner.start()
    await asyncio.sleep(duration)
    await scanner.stop()
    return found


def update_device_state(found: dict[str, dict]) -> tuple[list, list]:
    """Update accumulated device state. Returns (new_devices, updated_devices)."""
    global scan_count
    now = datetime.now().isoformat()
    new_devices = []
    updated_devices = []

    for addr, info in found.items():
        is_new = addr not in device_state
        if is_new:
            device_state[addr] = {
                "mac": addr,
                "name": info["name"],
                "companyId": info["companyId"],
                "companyName": info["companyName"],
                "seenCount": 0,
                "rssiSamples": [],
                "rssi": 0,
                "serviceUuids": info["serviceUuids"],
                "firstSeen": now,
                "lastSeen": now,
                "gatewayNode": NODE_NAME,
            }

        d = device_state[addr]
        d["seenCount"] += 1
        d["lastSeen"] = now
        if info["name"]:
            d["name"] = info["name"]
        if info["companyId"] is not None:
            d["companyId"] = info["companyId"]
            d["companyName"] = info["companyName"]

        # Rolling RSSI average (last 20 samples)
        d["rssiSamples"].append(info["rssi"])
        if len(d["rssiSamples"]) > 20:
            d["rssiSamples"] = d["rssiSamples"][-20:]
        d["rssi"] = sum(d["rssiSamples"]) / len(d["rssiSamples"])

        # Persistence = seenCount / totalScans
        d["persistence"] = d["seenCount"] / scan_count if scan_count > 0 else 0

        # Merge service UUIDs
        existing_svcs = set(d.get("serviceUuids", []))
        existing_svcs.update(info["serviceUuids"])
        d["serviceUuids"] = list(existing_svcs)

        if is_new:
            new_devices.append(d)
        else:
            updated_devices.append(d)

    return new_devices, updated_devices


def device_mqtt_payload(d: dict) -> dict:
    """Build MQTT payload for a device state update."""
    return {
        "mac": d["mac"],
        "name": d.get("name"),
        "companyId": d.get("companyId"),
        "companyName": d.get("companyName"),
        "rssi": round(d.get("rssi", 0), 1),
        "persistence": round(d.get("persistence", 0), 3),
        "seenCount": d.get("seenCount", 0),
        "totalScans": scan_count,
        "serviceUuids": d.get("serviceUuids", []),
        "gatewayNode": NODE_NAME,
        "firstSeen": d.get("firstSeen"),
        "lastSeen": d.get("lastSeen"),
    }


# ---------- Device Commands ----------

async def execute_command(cmd: dict):
    """Execute a BLE command against a device."""
    mac = cmd.get("_target_mac", "")
    protocol = cmd.get("protocol", "generic")
    command = cmd.get("command", "")
    params = cmd.get("params", {})
    mac_hex = mac.replace(":", "")

    print(f"[cmd] {protocol}:{command} → {mac} params={params}")

    result_topic = f"{TOPIC_PREFIX}/command/{mac_hex}/result"

    try:
        adapter = get_protocol_adapter(protocol)
        if adapter is None:
            publish(result_topic, {
                "mac": mac, "command": command, "success": False,
                "error": f"Unknown protocol: {protocol}",
                "timestamp": datetime.now().isoformat(),
            })
            return

        # Find the BLE device by address
        # On macOS, we need to scan to get the CoreBluetooth UUID
        device = await find_device_by_mac(mac)
        if not device:
            publish(result_topic, {
                "mac": mac, "command": command, "success": False,
                "error": "Device not found in range",
                "timestamp": datetime.now().isoformat(),
            })
            return

        result = await adapter.execute(device, command, params)
        publish(result_topic, {
            "mac": mac, "command": command, "success": True,
            "result": result,
            "timestamp": datetime.now().isoformat(),
        })

        # Also publish updated state if the adapter returns it
        if "state" in result:
            state_topic = f"{TOPIC_PREFIX}/state/{mac_hex}"
            publish(state_topic, {
                "mac": mac, "protocol": protocol,
                "state": result["state"],
                "timestamp": datetime.now().isoformat(),
            })

    except Exception as e:
        print(f"[cmd] Error: {e}")
        publish(result_topic, {
            "mac": mac, "command": command, "success": False,
            "error": str(e),
            "timestamp": datetime.now().isoformat(),
        })


async def find_device_by_mac(target_mac: str, duration: int = 10) -> BLEDevice | None:
    """Scan briefly to find a specific device by MAC or name (macOS uses UUIDs)."""
    target = target_mac.lower()
    found = None

    def on_device(device: BLEDevice, adv: AdvertisementData):
        nonlocal found
        if found:
            return
        # On macOS, device.address is a UUID; device.name may be the MAC
        addr = device.address.lower()
        name = (device.name or "").lower()
        if addr == target or name == target:
            found = device

    scanner = BleakScanner(detection_callback=on_device)
    await scanner.start()

    # Wait up to duration seconds, but stop early if found
    for _ in range(duration * 10):
        if found:
            break
        await asyncio.sleep(0.1)

    await scanner.stop()
    return found


# ---------- Characterization ----------

async def characterize_device(device: BLEDevice) -> dict:
    """Connect to a device and enumerate its GATT services."""
    services_info = []
    try:
        async with BleakClient(device, timeout=15.0) as client:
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
                    }
                    # Try to read readable characteristics
                    if "read" in char.properties:
                        try:
                            val = await client.read_gatt_char(char.uuid)
                            ch["value_hex"] = val.hex()
                            try:
                                decoded = val.decode("utf-8").strip()
                                if decoded.isprintable() and decoded:
                                    ch["value_str"] = decoded
                            except Exception:
                                pass
                        except Exception:
                            pass
                    svc["characteristics"].append(ch)
                services_info.append(svc)
    except Exception as e:
        return {"error": str(e), "services": []}

    return {"services": services_info}


# ---------- Main Loop ----------

async def process_commands():
    """Process commands from the MQTT queue."""
    while running:
        try:
            cmd = command_queue.get_nowait()
            if cmd.get("_action") == "scan":
                print("[cmd] Forced scan requested")
                # The main loop will pick this up
            elif "_target_mac" in cmd:
                await execute_command(cmd)
        except asyncio.QueueEmpty:
            pass
        await asyncio.sleep(0.1)


async def scan_loop():
    """Main scanning loop."""
    global scan_count, running

    while running:
        scan_start = time.time()
        print(f"[scan] #{scan_count + 1} starting...", end=" ", flush=True)

        found = await run_scan(SCAN_DURATION)
        scan_count += 1

        new_devs, updated_devs = update_device_state(found)

        print(f"found {len(found)} ({len(new_devs)} new, {len(device_state)} total)")

        # Publish new discoveries
        for d in new_devs:
            publish(f"{TOPIC_PREFIX}/devices/discovered", device_mqtt_payload(d))

        # Batch update all seen devices (every 10 scans to reduce chatter)
        if scan_count % 10 == 0:
            for addr, d in device_state.items():
                publish(f"{TOPIC_PREFIX}/devices/updated", device_mqtt_payload(d))

        # Detect lost devices (not seen in last 20 scans despite 50%+ prior persistence)
        if scan_count > 20 and scan_count % 10 == 0:
            for addr, d in device_state.items():
                was_persistent = d["seenCount"] / scan_count < 0.1
                not_recent = d["lastSeen"] < device_state.get("__last_report", {}).get("time", "")
                # Simple heuristic: if persistence dropped below 10% and it used to be higher
                if d.get("_prev_persistence", 0) > 0.5 and d["persistence"] < 0.1:
                    publish(f"{TOPIC_PREFIX}/devices/lost", device_mqtt_payload(d))
                d["_prev_persistence"] = d["persistence"]

        # Publish gateway status
        publish_gateway_status()

        # Wait for next scan
        elapsed = time.time() - scan_start
        wait = max(0, SCAN_INTERVAL - elapsed)
        if running and wait > 0:
            await asyncio.sleep(wait)


def signal_handler(sig, frame):
    global running
    print("\n[gateway] Shutting down...")
    running = False


async def main():
    signal.signal(signal.SIGINT, signal_handler)
    signal.signal(signal.SIGTERM, signal_handler)

    # Connect MQTT
    mqttc.on_connect = on_mqtt_connect
    mqttc.on_message = on_mqtt_message

    try:
        mqttc.connect(MQTT_HOST, MQTT_PORT, 60)
        mqttc.loop_start()
    except Exception as e:
        print(f"[mqtt] Connection failed: {e}")
        print("[mqtt] Running in standalone mode (no MQTT)")

    print(f"[gateway] BLE Gateway '{NODE_NAME}' starting")
    print(f"[gateway] Scan: {SCAN_DURATION}s every {SCAN_INTERVAL}s")
    print(f"[gateway] MQTT: {MQTT_HOST}:{MQTT_PORT}")

    # Run scanner and command processor concurrently
    try:
        await asyncio.gather(
            scan_loop(),
            process_commands(),
        )
    finally:
        publish_gateway_status()
        mqttc.loop_stop()
        mqttc.disconnect()
        print(f"[gateway] Stopped after {scan_count} scans, {len(device_state)} devices")


if __name__ == "__main__":
    asyncio.run(main())
