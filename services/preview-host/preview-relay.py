"""Orbit talks to this; this talks to the picture service. One way only, one address only."""
import asyncio
import sys

SERVICE = (sys.argv[1] + ".10", 3000)
NOT_FROM = sys.argv[1] + "."  # the picture service's own network is never served


async def pour(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
        writer.write_eof()
    except OSError:
        writer.close()


async def serve(reader, writer):
    peer = writer.get_extra_info("peername")
    if not peer or peer[0].startswith(NOT_FROM):
        writer.close()
        return
    try:
        up_reader, up_writer = await asyncio.wait_for(asyncio.open_connection(*SERVICE), 5)
    except (OSError, asyncio.TimeoutError):
        writer.close()
        return
    try:
        # Longer than Orbit waits for a picture, so a stuck connection does not stay for good
        await asyncio.wait_for(asyncio.gather(pour(reader, up_writer), pour(up_reader, writer)), 60)
    except (OSError, asyncio.TimeoutError):
        pass
    finally:
        up_writer.close()
        writer.close()


async def main():
    async with await asyncio.start_server(serve, "0.0.0.0", 3000) as server:
        await server.serve_forever()


asyncio.run(main())
