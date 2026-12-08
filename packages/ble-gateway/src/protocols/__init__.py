"""
BLE protocol adapters — each adapter speaks a device-specific protocol.

The gateway routes commands to the appropriate adapter based on the
"protocol" field in the MQTT command payload.
"""

from protocols.base import BLEProtocolAdapter
from protocols.sleepnumber import SleepNumberAdapter
from protocols.govee import GoveeProtocolAdapter
from protocols.generic import GenericAdapter

_adapters: dict[str, BLEProtocolAdapter] = {
    "sleepnumber": SleepNumberAdapter(),
    "govee": GoveeProtocolAdapter(),
    "generic": GenericAdapter(),
}


def get_protocol_adapter(name: str) -> BLEProtocolAdapter | None:
    """Get a protocol adapter by name."""
    return _adapters.get(name)


def register_adapter(name: str, adapter: BLEProtocolAdapter):
    """Register a new protocol adapter."""
    _adapters[name] = adapter


def list_adapters() -> list[str]:
    """List all registered protocol adapter names."""
    return list(_adapters.keys())
