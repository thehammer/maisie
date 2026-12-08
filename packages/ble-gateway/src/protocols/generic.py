"""
Generic BLE protocol adapter — works with any device via raw GATT operations.

This is the fallback adapter for devices that don't have a specific protocol
implementation. It exposes basic operations:
- characterize: enumerate services and characteristics
- read: read a characteristic by UUID
- write: write to a characteristic by UUID
- notify: subscribe to notifications (briefly) and return received data
"""

import asyncio
from bleak import BleakClient
from bleak.backends.device import BLEDevice

from protocols.base import BLEProtocolAdapter


class GenericAdapter(BLEProtocolAdapter):

    @property
    def name(self) -> str:
        return "generic"

    @property
    def company_ids(self) -> list[int]:
        return []  # matches nothing by company ID — used explicitly

    async def characterize(self, device: BLEDevice) -> dict:
        """Connect and enumerate all GATT services/characteristics."""
        capabilities = {}
        try:
            async with BleakClient(device, timeout=15.0) as client:
                for service in client.services:
                    svc_key = service.description or service.uuid
                    chars = []
                    for char in service.characteristics:
                        chars.append({
                            "uuid": char.uuid,
                            "description": char.description or "",
                            "properties": list(char.properties),
                        })
                    capabilities[svc_key] = [
                        p for c in chars for p in c["properties"]
                    ]
        except Exception as e:
            capabilities["_error"] = str(e)

        return capabilities

    async def execute(self, device: BLEDevice, command: str, params: dict) -> dict:
        """Execute a raw GATT operation."""
        if command == "characterize":
            caps = await self.characterize(device)
            return {"capabilities": caps}

        elif command == "read":
            uuid = params.get("uuid", "")
            if not uuid:
                return {"error": "Missing 'uuid' parameter"}

            async with BleakClient(device, timeout=15.0) as client:
                try:
                    val = await client.read_gatt_char(uuid)
                    result = {"hex": val.hex(), "bytes": list(val)}
                    try:
                        decoded = val.decode("utf-8").strip()
                        if decoded.isprintable() and decoded:
                            result["string"] = decoded
                    except Exception:
                        pass
                    return result
                except Exception as e:
                    return {"error": str(e)}

        elif command == "write":
            uuid = params.get("uuid", "")
            data_hex = params.get("data", "")
            response = params.get("response", False)
            if not uuid or not data_hex:
                return {"error": "Missing 'uuid' or 'data' parameter"}

            async with BleakClient(device, timeout=15.0) as client:
                try:
                    data = bytes.fromhex(data_hex)
                    await client.write_gatt_char(uuid, data, response=response)
                    return {"written": len(data)}
                except Exception as e:
                    return {"error": str(e)}

        elif command == "notify":
            uuid = params.get("uuid", "")
            duration = params.get("duration", 5)
            if not uuid:
                return {"error": "Missing 'uuid' parameter"}

            received = []
            def on_notify(_, data):
                received.append(bytes(data).hex())

            async with BleakClient(device, timeout=15.0) as client:
                try:
                    await client.start_notify(uuid, on_notify)
                    await asyncio.sleep(min(duration, 30))  # cap at 30s
                    await client.stop_notify(uuid)
                    return {"notifications": received, "count": len(received)}
                except Exception as e:
                    return {"error": str(e)}

        else:
            return {"error": f"Unknown command: {command}. Available: characterize, read, write, notify"}
