"""Memory Palace data service (API only; the reflection app at the repo root is the UI).

    python -m palace                 # http://127.0.0.1:8770 (localhost only)

The reflection app reads the dataset files directly (server/palace.ts), so this service is only
needed for live devices: it streams and records the ring.

REST
    GET /api/devices                         device kinds (glasses/watch disabled) + ring state
    GET /api/datasets                        dataset manifests + live recording sources
    GET /api/datasets/{id}/days/{date}[?participant=<pid>]   one day: episodes, signals, annotations
    GET /api/datasets/{id}/media/{path}      keyframes / clips referenced by a day
WebSocket /ws
    server -> {type: hello|device|sample|log, ...}
    client -> {op: "ring.connect"} | {op: "ring.disconnect"}
"""

from __future__ import annotations

import argparse
import asyncio
import json
import time
from typing import Any

from aiohttp import WSMsgType, web

from . import DATA_DIR
from .datasets import DatasetError, DatasetStore
from .devices import DEVICE_KINDS
from .devices.ring import RingDevice


class Hub:
    def __init__(self) -> None:
        self.clients: set[web.WebSocketResponse] = set()
        self.queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.store = DatasetStore(DATA_DIR)
        self.ring = RingDevice(self.broadcast, DATA_DIR / "recordings")
        self.logs: list[dict[str, Any]] = []

    def broadcast(self, ev: dict[str, Any]) -> None:
        if ev.get("type") == "log":
            self.logs = (self.logs + [ev])[-200:]
        self.queue.put_nowait(ev)

    async def pump(self) -> None:
        while True:
            ev = await self.queue.get()
            msg = json.dumps(ev)
            for ws in list(self.clients):
                try:
                    await ws.send_str(msg)
                except (ConnectionError, RuntimeError):
                    self.clients.discard(ws)


HUB = web.AppKey("hub", Hub)


async def devices(req: web.Request) -> web.Response:
    hub = req.app[HUB]
    return web.json_response({"devices": DEVICE_KINDS, "ring": hub.ring.snapshot()})


async def datasets(req: web.Request) -> web.Response:
    return web.json_response({"datasets": req.app[HUB].store.list()})


async def day(req: web.Request) -> web.StreamResponse:
    try:
        res = req.app[HUB].store.day(req.match_info["ds"], req.match_info["date"], req.query.get("participant"))
    except (DatasetError, KeyError) as e:
        raise web.HTTPNotFound(text=str(e)) from e
    if isinstance(res, dict):
        return web.json_response(res)
    return web.FileResponse(res, headers={"Content-Type": "application/json"})


async def media(req: web.Request) -> web.FileResponse:
    try:
        path = req.app[HUB].store.media(req.match_info["ds"], req.match_info["path"])
    except DatasetError as e:
        raise web.HTTPNotFound(text=str(e)) from e
    return web.FileResponse(path, headers={"Cache-Control": "max-age=3600"})


async def ws_handler(req: web.Request) -> web.WebSocketResponse:
    hub = req.app[HUB]
    ws = web.WebSocketResponse(heartbeat=20)
    await ws.prepare(req)
    await ws.send_str(json.dumps({"type": "hello", "t": time.time(), "devices": DEVICE_KINDS,
                                  "ring": hub.ring.snapshot(), "logs": hub.logs[-50:]}))
    for s in hub.ring.recent_samples():
        await ws.send_str(json.dumps(s))
    hub.clients.add(ws)
    try:
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                m = json.loads(msg.data)
            except json.JSONDecodeError:
                continue
            op = m.get("op")
            if op == "ring.connect":
                await hub.ring.start()
            elif op == "ring.disconnect":
                asyncio.create_task(hub.ring.stop())
    finally:
        hub.clients.discard(ws)
    return ws


def make_app() -> web.Application:
    app = web.Application()
    hub = Hub()
    app[HUB] = hub

    async def lifecycle(app: web.Application):  # type: ignore[no-untyped-def]
        task = asyncio.create_task(hub.pump())
        yield
        await hub.ring.close()
        task.cancel()

    app.cleanup_ctx.append(lifecycle)
    app.router.add_get("/api/devices", devices)
    app.router.add_get("/api/datasets", datasets)
    app.router.add_get("/api/datasets/{ds}/days/{date}", day)
    app.router.add_get("/api/datasets/{ds}/media/{path:.+}", media)
    app.router.add_get("/ws", ws_handler)
    return app


def main() -> None:
    ap = argparse.ArgumentParser(description="Memory Palace local server")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8770)
    a = ap.parse_args()
    url = f"http://{a.host}:{a.port}/"
    print(f"Memory Palace data service -> {url}api/datasets")
    web.run_app(make_app(), host=a.host, port=a.port, print=None)


if __name__ == "__main__":
    main()
