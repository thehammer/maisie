"""
Govee BLE protocol adapter — H805C Gemstone & compatible strips.

Protocol notes (from reverse engineering):
  Service:    02f00000-0000-0000-0000-00000000fe00
  Write:      02f00000-0000-0000-0000-00000000ff01 (write-without-response)
  Notify:     02f00000-0000-0000-0000-00000000ff02

  Packet format: 20 bytes
    [0x33, cmd, param0..param16, xor_checksum]

  Commands:
    0x01  power     param[0] = 0x01 on / 0x00 off
    0x04  brightness  param[0] = 0..0xFF
    0x05  color     param[0]=0x02, param[1..3]=R,G,B (solid color)
                    param[0]=0x01, param[1]=color_temp (white temp 0-100)
    0x0D  scene     param[0]=scene_id (1-based Govee scene number)

  Segment control requires either:
    - BLE with increased MTU (BLE 4.2, up to 512 bytes) — rarely supported by phone stacks
    - WiFi LAN API (UDP multicast to 239.255.255.250:4001) — preferred for per-segment color

  Company IDs:
    0x8843 (Govee newer devices)
    0x8803 (Govee older devices)
    0x8802 (ihoment / early Govee)
"""

import asyncio
import functools
from bleak import BleakClient
from bleak.backends.device import BLEDevice

from protocols.base import BLEProtocolAdapter

# GATT characteristics
GOVEE_SERVICE  = "02f00000-0000-0000-0000-00000000fe00"
GOVEE_WRITE    = "02f00000-0000-0000-0000-00000000ff01"
GOVEE_NOTIFY   = "02f00000-0000-0000-0000-00000000ff02"

# Legacy service (older firmware)
LEGACY_SERVICE = "00010203-0405-0607-0809-0a0b0c0d1910"
LEGACY_WRITE   = "00010203-0405-0607-0809-0a0b0c0d2b11"
LEGACY_NOTIFY  = "00010203-0405-0607-0809-0a0b0c0d2b10"

# Command bytes
CMD_POWER      = 0x01
CMD_BRIGHTNESS = 0x04
CMD_COLOR      = 0x05
CMD_SCENE      = 0x0D
CMD_QUERY      = 0xAA  # query state (response comes on notify char)

# Color mode param
COLOR_MODE_RGB  = 0x02
COLOR_MODE_TEMP = 0x01

# Scene IDs (Govee built-in scenes, subset)
SCENES = {
    "sunset":     1,
    "party":      2,
    "romantic":   3,
    "fire":       4,
    "christmas":  5,
    "forest":     6,
    "ocean":      7,
    "4th_july":   8,
    "rainbow":    9,
    "meteor":    10,
}


def _packet(cmd: int, params: list[int]) -> bytes:
    """Build a Govee 20-byte command packet with XOR checksum."""
    pkt = bytearray(20)
    pkt[0] = 0x33
    pkt[1] = cmd
    for i, v in enumerate(params):
        if 2 + i < 19:
            pkt[2 + i] = v & 0xFF
    # XOR checksum over bytes 0..18
    pkt[19] = functools.reduce(lambda a, b: a ^ b, pkt[:19])
    return bytes(pkt)


class GoveeProtocolAdapter(BLEProtocolAdapter):
    """
    BLE adapter for Govee H805C Gemstone and compatible strips.

    Capabilities:
      power:      on/off
      brightness: 0..100 (percent)
      color:      RGB solid color
      scene:      named scene / animation
      state:      read current power/brightness/color
    """

    @property
    def name(self) -> str:
        return "govee"

    @property
    def company_ids(self) -> list[int]:
        return [0x8843, 0x8803, 0x8802]

    def matches(self, company_id, name, service_uuids) -> bool:
        if super().matches(company_id, name, service_uuids):
            return True
        if name and "govee" in name.lower():
            return True
        if name and "ihoment" in name.lower():
            return True
        # Service UUID match
        if service_uuids:
            for uuid in service_uuids:
                if uuid.lower().startswith("02f00000") or uuid.lower().startswith("00010203"):
                    return True
        return False

    async def characterize(self, device: BLEDevice) -> dict:
        """Connect and enumerate capabilities."""
        capabilities = {}
        timeout = 15.0

        async with BleakClient(device, timeout=timeout) as client:
            svcs = [str(s.uuid).lower() for s in client.services]
            has_new = GOVEE_SERVICE in svcs
            has_legacy = LEGACY_SERVICE in svcs

            capabilities["power"]      = ["on", "off", "toggle"]
            capabilities["brightness"] = ["set"]  # 0-100
            capabilities["color"]      = ["set_rgb", "set_temp"]  # RGB or color temp
            capabilities["scene"]      = ["set"] + list(SCENES.keys())
            capabilities["state"]      = ["read"]
            capabilities["protocol_variant"] = ["new" if has_new else "legacy"]

        return capabilities

    async def execute(self, device: BLEDevice, command: str, params: dict) -> dict:
        """Execute a command on the device."""
        timeout = 15.0

        async with BleakClient(device, timeout=timeout) as client:
            # Detect which service to use
            svcs = [str(s.uuid).lower() for s in client.services]
            has_new = GOVEE_SERVICE in svcs

            if has_new:
                write_char = GOVEE_WRITE
                notify_char = GOVEE_NOTIFY
            else:
                write_char = LEGACY_WRITE
                notify_char = LEGACY_NOTIFY

            if command == "power":
                state = params.get("state", "on")
                if state == "toggle":
                    # Read current state, then toggle
                    current = await self._query_state(client, write_char, notify_char)
                    state = "off" if current.get("power") else "on"
                val = 0x01 if state in ("on", True, 1) else 0x00
                pkt = _packet(CMD_POWER, [val])
                await client.write_gatt_char(write_char, pkt, response=False)
                return {"power": bool(val), "command": "power", "state": state}

            elif command == "brightness":
                level = int(params.get("level", 100))
                level = max(0, min(100, level))
                val = int(level * 255 / 100)
                pkt = _packet(CMD_BRIGHTNESS, [val])
                await client.write_gatt_char(write_char, pkt, response=False)
                return {"brightness": level, "command": "brightness"}

            elif command == "color":
                r = int(params.get("r", 255))
                g = int(params.get("g", 255))
                b = int(params.get("b", 255))
                r, g, b = max(0, min(255, r)), max(0, min(255, g)), max(0, min(255, b))
                pkt = _packet(CMD_COLOR, [COLOR_MODE_RGB, r, g, b])
                await client.write_gatt_char(write_char, pkt, response=False)
                return {"r": r, "g": g, "b": b, "command": "color"}

            elif command == "color_temp":
                # temp is 0 (warm) to 100 (cool)
                temp = int(params.get("temp", 50))
                temp = max(0, min(100, temp))
                pkt = _packet(CMD_COLOR, [COLOR_MODE_TEMP, temp])
                await client.write_gatt_char(write_char, pkt, response=False)
                return {"temp": temp, "command": "color_temp"}

            elif command == "scene":
                scene_name = params.get("scene", "rainbow")
                scene_id = SCENES.get(scene_name, int(params.get("scene_id", 9)))
                pkt = _packet(CMD_SCENE, [scene_id])
                await client.write_gatt_char(write_char, pkt, response=False)
                return {"scene": scene_name, "scene_id": scene_id, "command": "scene"}

            elif command == "state":
                state = await self._query_state(client, write_char, notify_char)
                return {**state, "command": "state"}

            else:
                raise ValueError(f"Unknown Govee command: {command!r}")

    async def _query_state(self, client: BleakClient, write_char: str, notify_char: str) -> dict:
        """
        Request current device state via GATT notify.
        Note: Some devices don't respond to state queries — returns empty dict if no response.
        """
        state = {}
        response = asyncio.Event()

        def on_notify(handle, data: bytes):
            nonlocal state
            # State response format: [0xAA, 0x01, power, 0x00, brightness, ...]
            if len(data) >= 5 and data[0] == 0xAA:
                state["power"] = bool(data[2])
                state["brightness"] = int(data[4] * 100 / 255)
                if len(data) >= 8 and data[5] == COLOR_MODE_RGB:
                    state["r"] = data[6]
                    state["g"] = data[7]
                    state["b"] = data[8] if len(data) > 8 else 0
            response.set()

        try:
            await client.start_notify(notify_char, on_notify)
            pkt = _packet(CMD_QUERY, [0x01])
            await client.write_gatt_char(write_char, pkt, response=False)
            await asyncio.wait_for(response.wait(), timeout=3.0)
        except asyncio.TimeoutError:
            pass  # Device didn't respond — state will be empty
        except Exception:
            pass
        finally:
            try:
                await client.stop_notify(notify_char)
            except Exception:
                pass

        return state
