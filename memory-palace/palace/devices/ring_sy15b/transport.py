"""bleak transport: find/connect/reconnect, read, subscribe, guarded write.

All writes go through `ring.protocol.WriteGuard`; there is no other write path.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from bleak import BleakClient, BleakScanner
from bleak.backends.characteristic import BleakGATTCharacteristic
from bleak.backends.device import BLEDevice

from . import config as C
from .logbook import SessionLog
from .protocol import WriteGuard

NotifyCallback = Callable[[str, int, bytes], None | Awaitable[None]]


async def find_ring(address: str | None = None, timeout: float = 15.0) -> BLEDevice | None:
    def match(dev: BLEDevice, adv: Any) -> bool:
        if address:
            return dev.address.upper() == address.upper()
        return (adv.local_name or dev.name or "").startswith(C.DEVICE_NAME)

    return await BleakScanner.find_device_by_filter(match, timeout=timeout)


@dataclass
class RingTransport:
    guard: WriteGuard
    log: SessionLog
    address: str | None = None
    client: BleakClient | None = None
    _disconnected: asyncio.Event = field(default_factory=asyncio.Event)

    async def connect(self, retries: int = 3, timeout: float = 15.0) -> None:
        for attempt in range(1, retries + 1):
            dev = await find_ring(self.address, timeout)
            if dev is None:
                self.log.write("event", note=f"scan miss (attempt {attempt})")
            else:
                self._disconnected.clear()
                self.client = BleakClient(dev, disconnected_callback=self._on_disconnect)
                try:
                    await self.client.connect()
                    self.log.write("event", note=f"connected {dev.address} mtu={self.client.mtu_size}")
                    return
                except Exception as e:  # noqa: BLE001
                    self.log.write("event", note=f"connect failed: {e!r}")
            await asyncio.sleep(10)  # CLAUDE.md: disconnect, wait 10 s, rescan
        raise ConnectionError("ring not reachable -- put it on the charger and retry later")

    def _on_disconnect(self, _client: BleakClient) -> None:
        self._disconnected.set()
        self.log.write("event", note="disconnected")

    @property
    def disconnected(self) -> asyncio.Event:
        return self._disconnected

    async def disconnect(self) -> None:
        if self.client and self.client.is_connected:
            await self.client.disconnect()

    def _char(self, uuid: str) -> BleakGATTCharacteristic:
        assert self.client is not None
        ch = self.client.services.get_characteristic(uuid)
        if ch is None:
            raise KeyError(f"characteristic {uuid} not found")
        return ch

    def _svc_of(self, ch: BleakGATTCharacteristic) -> str:
        return ch.service_uuid

    async def read(self, uuid: str) -> bytes:
        assert self.client is not None
        ch = self._char(uuid)
        raw = bytes(await self.client.read_gatt_char(ch))
        self.log.write("read", service=self._svc_of(ch), char=ch.uuid, handle=ch.handle, data=raw)
        return raw

    def notify_chars(self) -> list[BleakGATTCharacteristic]:
        assert self.client is not None
        return [
            ch
            for svc in self.client.services
            for ch in svc.characteristics
            if {"notify", "indicate"} & set(ch.properties)
        ]

    async def subscribe(self, ch: BleakGATTCharacteristic, cb: NotifyCallback | None = None) -> None:
        """Enable notifications (CCCD write is allowed in all phases -- rule 1)."""
        assert self.client is not None

        async def handler(c: BleakGATTCharacteristic, data: bytearray) -> None:
            raw = bytes(data)
            self.log.write("notify", service=c.service_uuid, char=c.uuid, handle=c.handle, data=raw)
            if cb:
                r = cb(c.uuid, c.handle, raw)
                if asyncio.iscoroutine(r):
                    await r

        await self.client.start_notify(ch, handler)
        self.log.write("subscribe", service=ch.service_uuid, char=ch.uuid, handle=ch.handle)

    async def write(self, uuid: str, data: bytes, response: bool = True) -> None:
        """The ONLY write path. Raises BlockedWriteError if the guard refuses."""
        assert self.client is not None
        ch = self._char(uuid)
        try:
            self.guard.check(ch.uuid, data)
        except PermissionError as e:
            self.log.write("write_refused", char=ch.uuid, handle=ch.handle, data=data, note=str(e))
            raise
        self.log.write("write", service=ch.service_uuid, char=ch.uuid, handle=ch.handle, data=data)
        await self.client.write_gatt_char(ch, data, response=response)
