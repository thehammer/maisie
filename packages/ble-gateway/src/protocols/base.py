"""Base class for BLE protocol adapters."""

from abc import ABC, abstractmethod
from bleak import BleakClient
from bleak.backends.device import BLEDevice


class BLEProtocolAdapter(ABC):
    """
    Base class for device-specific BLE protocol adapters.

    Each adapter knows how to:
    - Identify devices it can handle (by company ID, service UUIDs, or name)
    - Connect and characterize a device's capabilities
    - Execute commands (read state, control outputs, etc.)
    """

    @property
    @abstractmethod
    def name(self) -> str:
        """Protocol adapter name (e.g. 'sleepnumber')."""
        ...

    @property
    @abstractmethod
    def company_ids(self) -> list[int]:
        """Bluetooth SIG company IDs this adapter handles."""
        ...

    @abstractmethod
    async def characterize(self, device: BLEDevice) -> dict:
        """
        Connect and determine what this device can do.
        Returns a capabilities dict: { "capability_name": ["read", "write"], ... }
        """
        ...

    @abstractmethod
    async def execute(self, device: BLEDevice, command: str, params: dict) -> dict:
        """
        Execute a command on the device.
        Returns { "state": {...}, ...other_result_data }.
        """
        ...

    def matches(self, company_id: int | None, name: str | None, service_uuids: list[str] | None) -> bool:
        """Check if this adapter can handle a device based on advertisement data."""
        if company_id is not None and company_id in self.company_ids:
            return True
        return False
