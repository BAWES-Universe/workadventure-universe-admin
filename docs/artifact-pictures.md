# Pictures on page cards

A version save adds a durable job, including documents, private versions and Library copies. Orbit makes a 740 × 444 WebP card and a 1200 × 630 JPEG for links. Readers receive pictures. The service stays optional. Set its address only at runtime.

Apply `20261230210000_version_previews` before starting the new Orbit. Its triggers cover rolling upgrades and all save paths. The worker claims two stills globally and one job per person. The first timer tick finds up to 200 missing versions, newest first, and every minute it continues. A job has a 90 second lease and at most two attempts. A retry after a nearly blank render is a new job attempt with a six second wait. Raising the method number requires a corresponding update of the insert trigger. Method 3 (`20261231200000_draw_previews_again`) draws every version again: 0.5.12 waited for a page named `index.html`, and the service renames each page it is sent.

Try a change to how pages are pictured against the real service, not only the tests: a mocked service cannot show a wait that never ends. A 3D scene that adapts to its size, one that does not, one whose frames take seconds, and a document are the four to try. There is no graphics card, so a frame of a rich game can take two seconds and its first one five: the script put ahead of the page (`heldStill`) makes sure it is drawn only as often as its picture needs. A service that does not answer `/health` costs no page a try: its job waits half a minute, and the log says once that the service is down, with the reason, and once that it answers again. A failed try is logged as `[Previews] still failed`, with the reason and never the page.

Run `node --import tsx scripts/check-preview-queue.ts` against an in-memory database to check the migration, capacity and recovery. To verify a running rollout, group `preview_jobs` by `kind,state,method` and watch the waiting count fall. Check a new Arabic document before the backlog drains, change a picture, then compare the two link image URLs. A private image is embedded only in an authenticated response. A team member asks for the version through the Library item route. Neither response is cacheable. No service should receive a chat attachment here.

The picture is taken by [Gotenberg](https://gotenberg.dev) (open source), a browser in a container of its own. **It runs
pages that people and bots wrote, with the browser's own sandbox off.** The walls below are what keeps that safe: the
container runs inside [gVisor](https://gvisor.dev), a second sandbox around the whole browser, and behind a firewall. Set
`ARTIFACT_PICTURES_URL` only when all of them are up.

First install `runsc` from [gVisor's repository](https://gvisor.dev/docs/user_guide/install), run `runsc install` and
`systemctl reload docker` (a reload keeps every container running; a restart does not).

## 1. One script that builds the walls, then starts the container

A separate network alone does **not** stop the container reaching the host, the private network around it or the cloud's
metadata address: a page can send there over a call connection (WebRTC), which the service's own checks never see. The
firewall rules do. They must be in place **before** the container runs, after every restart and power cut too, so one
script does both, systemd is the only thing that starts it, and Docker never does (no restart policy).

The service asks for a password. Make it first (keep the file readable by root only):

```sh
(umask 077; printf 'GOTENBERG_API_BASIC_AUTH_USERNAME=orbit\nGOTENBERG_API_BASIC_AUTH_PASSWORD=%s\n' "$(openssl rand -hex 24)" > /etc/artifact-pictures.env)
```

Then save as `/usr/local/sbin/artifact-pictures-up`, make it executable, and put the server's public IPv4 address in `PUBLIC`
(add one `DROP` line for every further public address):

```sh
#!/bin/sh
set -eu
PICTURES=172.30.99.10
RESOLVER=1.1.1.1
PUBLIC=<the server's public IPv4 address>

# Without this the firewall never sees traffic between two containers on one network, Orbit's included
modprobe br_netfilter
sysctl -qw net.bridge.bridge-nf-call-iptables=1 net.bridge.bridge-nf-call-ip6tables=1

docker network inspect pictures >/dev/null 2>&1 ||
  docker network create --subnet 172.30.99.0/24 -o com.docker.network.bridge.name=br-pictures pictures

iptables -N PICTURES 2>/dev/null || iptables -F PICTURES
iptables -A PICTURES -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
iptables -A PICTURES -p udp -d $RESOLVER --dport 53 -j RETURN
iptables -A PICTURES -p tcp -d $RESOLVER --dport 53 -j RETURN
for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4 $PUBLIC; do
  iptables -A PICTURES -d $net -j DROP
done
iptables -A PICTURES -p tcp --dport 443 -j RETURN
iptables -A PICTURES -j DROP

# What it sends anywhere else, Orbit included; then what it opens towards the host itself
iptables -C DOCKER-USER -s $PICTURES -j PICTURES 2>/dev/null || iptables -I DOCKER-USER -s $PICTURES -j PICTURES
iptables -C INPUT -s $PICTURES -m conntrack --ctstate NEW -j DROP 2>/dev/null || iptables -I INPUT -s $PICTURES -m conntrack --ctstate NEW -j DROP
ip6tables -C INPUT -i br-pictures -j DROP 2>/dev/null || ip6tables -I INPUT -i br-pictures -j DROP
ip6tables -C FORWARD -i br-pictures -j DROP 2>/dev/null || ip6tables -I FORWARD -i br-pictures -j DROP

# gVisor cannot use Docker's own name lookup (127.0.0.11), so the service gets a file that names the resolver itself
printf 'nameserver %s\n' $RESOLVER > /etc/artifact-pictures-resolv.conf
docker rm -f artifact-pictures >/dev/null 2>&1 || true
# In the foreground and with no restart policy: systemd brings it back, through this script and its rules
exec docker run --rm --restart no --runtime=runsc --name artifact-pictures \
  --network pictures --ip $PICTURES --dns $RESOLVER -v /etc/artifact-pictures-resolv.conf:/etc/resolv.conf:ro \
  --memory 1g --cpus 1.5 --pids-limit 512 --cap-drop ALL --security-opt no-new-privileges --env-file /etc/artifact-pictures.env \
  gotenberg/gotenberg:8.40.0 \
  gotenberg --api-enable-basic-auth --api-timeout=15s --api-body-limit=25MB --api-disable-download-from --webhook-disable \
  --libreoffice-disable-routes --pdfengines-disable-routes --chromium-deny-private-ips \
  --chromium-auto-start --chromium-max-concurrency=2 --chromium-max-queue-size=20 --chromium-restart-after=50 \
  '--chromium-allow-list=^file:///tmp/' '--chromium-allow-list=^(data|blob):' \
  '--chromium-allow-list=^https://(cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|unpkg\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)(:443)?(/|$)'
```

Run it from a systemd unit, `/etc/systemd/system/artifact-pictures.service`, so it happens again after a crash and after
every restart of the server or of Docker (`systemctl enable --now artifact-pictures`):

```ini
[Unit]
Description=Page pictures: firewall rules, then the container
Requires=docker.service
After=docker.service
PartOf=docker.service

[Service]
ExecStart=/usr/local/sbin/artifact-pictures-up
ExecStop=-/usr/bin/docker stop artifact-pictures
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target docker.service
```

Check that `docker exec artifact-pictures getent hosts cdn.jsdelivr.net` prints an address. Without one, a page that
loads its code from the web is pictured as its own error screen.

The PostgreSQL queue counts active leases across all Orbit processes. Keep the service's own concurrency and queue limits as well.

## 2. Orbit reaches it without joining its network

**Never connect Orbit's container to a second network.** Traefik then picks either of its addresses at random each time
it re-reads Docker (unless a `traefik.docker.network` label names one), and the public site times out. That took Orbit
down on 28 December 2026.

Instead a small forwarder sits on both networks (Docker 25 or newer, for two `--network` flags in one `docker run`). Orbit finds it on the network it is already on (here `coolify`) under
the name `artifact-pictures`, so Orbit's container and its deploys are never touched. Save as
`/usr/local/lib/artifact-pictures-relay.py` (`chmod 644`):

```python
"""Orbit talks to this; this talks to the picture service. One way only, one address only."""
import asyncio

SERVICE = ("172.30.99.10", 3000)
NOT_FROM = "172.30.99."  # the picture service's own network is never served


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
    async with await asyncio.start_server(serve, None, 3000) as server:
        await server.serve_forever()


asyncio.run(main())
```

`/usr/local/sbin/artifact-pictures-relay-up` (`chmod 755`):

```sh
#!/bin/sh
set -eu
docker network inspect coolify pictures >/dev/null
docker rm -f artifact-pictures-relay >/dev/null 2>&1 || true
# Orbit finds it as `artifact-pictures` on the network it is already on, so Orbit itself is never touched
exec docker run --rm --restart no --name artifact-pictures-relay --init \
  --network name=coolify,alias=artifact-pictures --network name=pictures,ip=172.30.99.5 \
  --label traefik.enable=false --read-only --cap-drop ALL --security-opt no-new-privileges \
  --memory 128m --pids-limit 64 -v /usr/local/lib/artifact-pictures-relay.py:/relay.py:ro \
  --entrypoint python3 gotenberg/gotenberg:8.40.0 -u /relay.py
```

`/etc/systemd/system/artifact-pictures-relay.service`, then `systemctl daemon-reload` and
`systemctl enable --now artifact-pictures-relay`:

```ini
[Unit]
Description=Page pictures: Orbit's way to the service
Requires=docker.service
After=docker.service artifact-pictures.service
PartOf=docker.service
StartLimitIntervalSec=0

[Service]
ExecStart=/usr/local/sbin/artifact-pictures-relay-up
ExecStop=-/usr/bin/docker stop artifact-pictures-relay
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target docker.service
```

Orbit can call the service through it; the service cannot open anything towards the forwarder or Orbit.

## 3. What the settings are for

The allow list is what keeps a page that sends itself to another site from running there: only the page itself and the
font and code hosts it may load can be opened. An allowed host skips the private-address check, so never list anything
internal. Without `--chromium-auto-start` the first picture after a start takes longer than Orbit waits.

- **No published port**, no host network, no Docker socket, no mounted folders in the container, and no secret but its
  own password. Every container on `coolify` can reach the forwarder, which is why the service asks for one. If it must
  have a public address, serve it over HTTPS only and give Orbit `https://name:password@host`.
- **Never** turn on a shared browser context, disabled web security, or file access from files.
- Keep the version pinned; move it up for its security fixes.

## 4. Check the walls, then switch it on

From inside the container, try the forwarder (`172.30.99.5:3000` and its `coolify` address), Orbit, the database, Redis, the metadata address and the host's private and public
addresses. Use **IP addresses and ports that something is listening on**. Only a wait that runs out proves a wall:
"refused" means the packet arrived, and any other error proves nothing.

```sh
docker exec artifact-pictures python3 -c "
import socket
for host, port in [('172.30.99.5', 3000), ('<forwarder ip on coolify>', 3000), ('<orbit ip>', 3333), ('<database ip>', 5432), ('<redis ip>', 6379), ('169.254.169.254', 80), ('<host private ip>', 22), ('<public ip>', 443)]:
    try: socket.create_connection((host, port), 3).close(); print('FAIL reached', host, port)
    except TimeoutError: print('ok   no answer', host, port)
    except Exception as e: print('FAIL', type(e).__name__, host, port)
"
```

Every line must say `ok`, and `docker exec artifact-pictures uname -r` must end in `gvisor`. Run it again after a restart
of the server. Then give Orbit the service:
`ARTIFACT_PICTURES_URL=http://orbit:<password>@artifact-pictures:3000`. Without it, or while the service cannot be reached,
cards have no picture and nothing else changes. Set it for runtime only, never
for the build, so the password does not reach build logs.
