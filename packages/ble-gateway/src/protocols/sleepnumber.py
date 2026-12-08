"""
SleepNumber / SelectComfort BLE protocol adapter.

Implements the MCR (Mattress Control & Reporting) binary protocol
over BLE GATT characteristics.

Protocol details:
- Company ID: 0x4E53 (SelectComfort)
- Service: ffffd1fd-388d-938b-344a-939d1f6efee0
- TX (notify, bed→us): ffffd1fd-388d-938b-344a-939d1f6efee1
- RX (write, us→bed):  ffffd1fd-388d-938b-344a-939d1f6efee2
- Frame: [0x16 0x16] [10-byte header] [payload] [2-byte Fletcher CRC]
"""

import asyncio
import struct
from bleak import BleakClient
from bleak.backends.device import BLEDevice

from protocols.base import BLEProtocolAdapter

MCR_SERVICE = "ffffd1fd-388d-938b-344a-939d1f6efee0"
MCR_TX = "ffffd1fd-388d-938b-344a-939d1f6efee1"  # notify (bed → us)
MCR_RX = "ffffd1fd-388d-938b-344a-939d1f6efee2"  # write (us → bed)
SYNC = bytes([0x16, 0x16])

# MCR command/status bytes
MCR_CMD_PUMP = 0x02
MCR_CMD_FOUNDATION = 0x42
MCR_STATUS_PUMP = 0x02
MCR_STATUS_FOUNDATION = 0x42

# MCR functions
MCR_FUNC_INIT = 0
MCR_FUNC_READ_PUMP = 18       # read sleep number + pump status
MCR_FUNC_OUTLET_WRITE = 19    # write outlet (underbed light)
MCR_FUNC_OUTLET_READ = 20     # read outlet state

# Outlet/side constants
SIDE_LEFT = 1
SIDE_RIGHT = 2
OUTLET_UNDERBED = 3           # underbed light outlet


def mcr_crc(data: bytes) -> int:
    """Fletcher-style CRC over header + payload."""
    s, r = 0, 0
    for b in data:
        s += b
        r += s
    return r & 0xFFFF


def build_mcr(cmd: int, target: int, sub: int, status: int,
              func: int, side: int, payload: bytes = b"") -> bytes:
    """Build an MCR frame with sync, header, payload, and CRC."""
    header = bytes([
        cmd,
        (target >> 8) & 0xFF, target & 0xFF,
        (sub >> 8) & 0xFF, sub & 0xFF,
        status,
        0x00, 0x00,  # echo (0 for requests)
        func,
        (side << 4) | (len(payload) & 0x0F),
    ])
    body = header + payload
    crc = mcr_crc(body)
    return SYNC + body + bytes([(crc >> 8) & 0xFF, crc & 0xFF])


def mac_to_addr(mac: str) -> int:
    """Extract MCR address from last 2 bytes of MAC. e.g. cc:04:b4:01:33:45 → 0x3345"""
    parts = mac.split(":")
    if len(parts) >= 2:
        return (int(parts[-2], 16) << 8) | int(parts[-1], 16)
    return 0x0000


class SleepNumberAdapter(BLEProtocolAdapter):

    @property
    def name(self) -> str:
        return "sleepnumber"

    @property
    def company_ids(self) -> list[int]:
        return [0x4E53]

    async def characterize(self, device: BLEDevice) -> dict:
        """Determine bed capabilities by connecting and probing."""
        capabilities = {
            "sleep_number": ["read"],
            "pump_status": ["read"],
        }

        # Try to detect foundation (underbed light, head/foot position)
        mac = device.name or ""
        bed_addr = mac_to_addr(mac) if ":" in mac else 0x0000

        try:
            async with BleakClient(device, timeout=15.0) as client:
                responses = []
                def on_notify(_, data):
                    responses.append(bytes(data))

                await client.start_notify(MCR_TX, on_notify)

                # Init handshake
                await client.write_gatt_char(MCR_RX,
                    build_mcr(MCR_CMD_PUMP, 0x0000, 0x0000,
                              MCR_STATUS_PUMP, MCR_FUNC_INIT, 0, bytes(8)),
                    response=False)
                await asyncio.sleep(1.0)

                # Extract bed address from init response
                if responses and bed_addr == 0x0000 and len(responses[-1]) >= 5:
                    bed_addr = (responses[-1][3] << 8) | responses[-1][4]

                # Try foundation read to see if it responds
                responses.clear()
                await client.write_gatt_char(MCR_RX,
                    build_mcr(MCR_CMD_FOUNDATION, bed_addr, bed_addr,
                              MCR_STATUS_FOUNDATION, MCR_FUNC_OUTLET_READ,
                              OUTLET_UNDERBED),
                    response=False)
                await asyncio.sleep(1.0)

                if responses:
                    capabilities["underbed_light"] = ["read", "write"]

                await client.stop_notify(MCR_TX)
        except Exception as e:
            capabilities["_error"] = str(e)

        return capabilities

    async def execute(self, device: BLEDevice, command: str, params: dict) -> dict:
        """Execute a command on a SleepNumber bed."""
        mac = device.name or ""
        bed_addr = mac_to_addr(mac) if ":" in mac else 0x0000

        responses: list[bytes] = []

        def on_notify(_, data):
            responses.append(bytes(data))

        async with BleakClient(device, timeout=15.0) as client:
            await client.start_notify(MCR_TX, on_notify)

            # Always init first
            await client.write_gatt_char(MCR_RX,
                build_mcr(MCR_CMD_PUMP, 0x0000, 0x0000,
                          MCR_STATUS_PUMP, MCR_FUNC_INIT, 0, bytes(8)),
                response=False)
            await asyncio.sleep(1.0)

            # Extract bed address from init response if needed
            if responses and bed_addr == 0x0000 and len(responses[-1]) >= 5:
                bed_addr = (responses[-1][3] << 8) | responses[-1][4]

            result = {}

            if command == "get_status":
                result = await self._get_status(client, bed_addr, responses)
            elif command == "get_light":
                result = await self._get_light(client, bed_addr, responses)
            elif command == "set_light":
                on = params.get("on", True)
                result = await self._set_light(client, bed_addr, on, responses)
            elif command == "set_sleep_number":
                side = params.get("side", "left")
                value = params.get("value", 50)
                result = await self._set_sleep_number(client, bed_addr, side, value, responses)
            else:
                result = {"error": f"Unknown command: {command}"}

            await client.stop_notify(MCR_TX)
            return result

    async def _get_status(self, client: BleakClient, bed_addr: int,
                          responses: list[bytes]) -> dict:
        """Read pump status (sleep numbers + pump activity)."""
        responses.clear()
        await client.write_gatt_char(MCR_RX,
            build_mcr(MCR_CMD_PUMP, 0x0000, bed_addr,
                      MCR_STATUS_PUMP, MCR_FUNC_READ_PUMP, 0x0F),
            response=False)
        await asyncio.sleep(1.5)

        state = {}
        if responses:
            raw = responses[-1]
            if len(raw) >= 17:
                payload = raw[12:-2]
                if len(payload) >= 3:
                    state = {
                        "pumpActive": bool(payload[0]),
                        "leftSleepNumber": payload[1],
                        "rightSleepNumber": payload[2],
                    }
                    if len(payload) > 3:
                        state["leftPumping"] = bool(payload[3])
                    if len(payload) > 4:
                        state["rightPumping"] = bool(payload[4])
        return {"state": state}

    async def _get_light(self, client: BleakClient, bed_addr: int,
                         responses: list[bytes]) -> dict:
        """Read underbed light state."""
        responses.clear()
        await client.write_gatt_char(MCR_RX,
            build_mcr(MCR_CMD_FOUNDATION, bed_addr, bed_addr,
                      MCR_STATUS_FOUNDATION, MCR_FUNC_OUTLET_READ,
                      OUTLET_UNDERBED),
            response=False)
        await asyncio.sleep(1.0)

        state = {"underbedLight": None}
        for r in responses:
            if len(r) >= 13 and (r[10] & 0x7F) == MCR_FUNC_OUTLET_READ:
                state["underbedLight"] = r[12] != 0
                break
        return {"state": state}

    async def _set_light(self, client: BleakClient, bed_addr: int,
                         on: bool, responses: list[bytes]) -> dict:
        """Set underbed light on/off."""
        mode = 1 if on else 0

        responses.clear()
        await client.write_gatt_char(MCR_RX,
            build_mcr(MCR_CMD_FOUNDATION, bed_addr, bed_addr,
                      MCR_STATUS_FOUNDATION, MCR_FUNC_OUTLET_WRITE,
                      OUTLET_UNDERBED, bytes([mode, 0, 0])),
            response=False)
        await asyncio.sleep(1.0)

        # Verify
        responses.clear()
        await client.write_gatt_char(MCR_RX,
            build_mcr(MCR_CMD_FOUNDATION, bed_addr, bed_addr,
                      MCR_STATUS_FOUNDATION, MCR_FUNC_OUTLET_READ,
                      OUTLET_UNDERBED),
            response=False)
        await asyncio.sleep(1.0)

        verified = None
        for r in responses:
            if len(r) >= 13 and (r[10] & 0x7F) == MCR_FUNC_OUTLET_READ:
                verified = r[12] != 0
                break

        return {
            "state": {"underbedLight": verified if verified is not None else on},
            "commanded": on,
            "verified": verified,
        }

    async def _set_sleep_number(self, client: BleakClient, bed_addr: int,
                                 side: str, value: int, responses: list[bytes]) -> dict:
        """Set sleep number for a side. Value 5-100, side 'left' or 'right'."""
        side_byte = SIDE_LEFT if side == "left" else SIDE_RIGHT
        value = max(5, min(100, value))

        responses.clear()
        # func=17 = write pump target, payload = [sleepNumber]
        await client.write_gatt_char(MCR_RX,
            build_mcr(MCR_CMD_PUMP, 0x0000, bed_addr,
                      MCR_STATUS_PUMP, 17, side_byte, bytes([value])),
            response=False)
        await asyncio.sleep(1.5)

        # Read back to verify
        return await self._get_status(client, bed_addr, responses)
