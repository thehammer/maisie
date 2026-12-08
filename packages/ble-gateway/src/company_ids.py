"""
Bluetooth SIG company ID → friendly name mapping.
Subset of https://www.bluetooth.com/specifications/assigned-numbers/company-identifiers/
focused on devices commonly found in a smart home.
"""

COMPANY_IDS: dict[int, str] = {
    # Big tech
    0x004C: "Apple",
    0x0006: "Microsoft",
    0x0075: "Samsung",
    0x00E0: "Google",
    0x0171: "Amazon",

    # Smart home / IoT
    0x0059: "Nordic Semiconductor",
    0x02E5: "Espressif",
    0x4E53: "SelectComfort/SleepNumber",
    0x0499: "Ruuvi",
    0x02AA: "Tile",
    0x07FA: "Sonos",
    0x0CFA: "HALO",
    0x8843: "Govee",
    0x8803: "Govee",
    0x8802: "iHome/Govee",
    0x012D: "Garmin",
    0x0434: "Hatch",
    0x950C: "Feit Electric",

    # Printers / peripherals
    0x0609: "Epson",
    0x05D6: "Belkin",

    # Displays / AV
    0x3231: "Generic LED Strip",  # ELK-BLEDOM pattern
    0x0792: "Unknown-0792",
    0x2502: "Unknown-2502",
    0x0065: "Unknown-0065",
    0x5692: "Unknown-5692",
    0x82A8: "Unknown-82A8",
    0x20C6: "Unknown-20C6",
    0x2396: "Unknown-2396",
    0x0211: "Unknown-0211",
    0x1664: "Unknown-1664",
    0x0000: "Unknown-0000",
}
