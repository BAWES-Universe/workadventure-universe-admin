# Pictures on page cards

A chat card for a page, mini app or drawing shows the top of it. Orbit takes that picture once per version, the first time a
card asks, and keeps it in the artifact's folder. The reader's device only ever loads an image.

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

Save as `/usr/local/sbin/artifact-pictures-up`, make it executable, and put the server's public IPv4 address in `PUBLIC`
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

docker rm -f artifact-pictures >/dev/null 2>&1 || true
# In the foreground and with no restart policy: systemd brings it back, through this script and its rules
exec docker run --rm --restart no --runtime=runsc --name artifact-pictures \
  --network pictures --ip $PICTURES --dns $RESOLVER \
  --memory 1g --cpus 1.5 --pids-limit 512 --cap-drop ALL --security-opt no-new-privileges \
  gotenberg/gotenberg:8.40.0 \
  gotenberg --api-timeout=15s --api-body-limit=25MB --api-disable-download-from --webhook-disable \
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

Orbit draws two pictures at once, and one for any one owner, counted in each Orbit process: with several copies of Orbit
those add up, and the service's own `--chromium-max-concurrency` and `--chromium-max-queue-size` are the real limits.

## 2. Orbit joins that network

A deploy makes a new Orbit container, and a network joined by hand is lost with the old one (Coolify has no setting
for a second network). So `/usr/local/sbin/artifact-pictures-join` joins every Orbit container as it starts. `LABEL` is
one all of Orbit's containers carry and nothing else does (on Coolify, `coolify.applicationId=<number>`):

```sh
#!/bin/sh
# Keeps Orbit on the pictures network: every Orbit container joins it as it starts, after a deploy too
set -eu
LABEL="${1:-<the label every Orbit container has>}"
join() {
  docker inspect -f '{{json .NetworkSettings.Networks}}' "$1" | grep -q '"pictures"' || docker network connect pictures "$1"
}
since=$(date +%s)
for id in $(docker ps -q --filter "label=$LABEL"); do join "$id"; done
docker events --since "$since" --filter type=container --filter event=start --filter "label=$LABEL" --format '{{.Actor.ID}}' |
  while read -r id; do join "$id" || true; done
```

```ini
[Unit]
Description=Page pictures: keep Orbit on the pictures network
Requires=docker.service
After=docker.service artifact-pictures.service
PartOf=docker.service

[Service]
ExecStart=/usr/local/sbin/artifact-pictures-join
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target docker.service
```

Save the unit as `/etc/systemd/system/artifact-pictures-join.service` and `systemctl enable --now` it.
Orbit can call the container; the container cannot open anything towards Orbit.

## 3. What the settings are for

The allow list is what keeps a page that sends itself to another site from running there: only the page itself and the
font and code hosts it may load can be opened. An allowed host skips the private-address check, so never list anything
internal. Without `--chromium-auto-start` the first picture after a start takes longer than Orbit waits.

- **No published port**, no host network, no Docker socket, no mounted folders, no secrets in the container. If it must
  have a public address, start it with `--api-enable-basic-auth` (`GOTENBERG_API_BASIC_AUTH_USERNAME`,
  `GOTENBERG_API_BASIC_AUTH_PASSWORD`), serve it over HTTPS only, and give Orbit `https://name:password@host`.
- **Never** turn on a shared browser context, disabled web security, or file access from files.
- Keep the version pinned; move it up for its security fixes.

## 4. Check the walls, then switch it on

From inside the container, try Orbit, the database, Redis, the metadata address and the host's private and public
addresses. Use **IP addresses and ports that something is listening on**. Only a wait that runs out proves a wall:
"refused" means the packet arrived, and any other error proves nothing.

```sh
docker exec artifact-pictures python3 -c "
import socket
for host, port in [('<orbit ip on this network>', 3333), ('<database ip>', 5432), ('<redis ip>', 6379), ('169.254.169.254', 80), ('<host private ip>', 22), ('<public ip>', 443)]:
    try: socket.create_connection((host, port), 3).close(); print('FAIL reached', host, port)
    except TimeoutError: print('ok   no answer', host, port)
    except Exception as e: print('FAIL', type(e).__name__, host, port)
"
```

Every line must say `ok`, and `docker exec artifact-pictures uname -r` must end in `gvisor`. Run it again after a restart
of the server. Then give Orbit the service:
`ARTIFACT_PICTURES_URL=http://artifact-pictures:3000`. Without it, cards have no picture and nothing else changes.
