# Pictures on page cards

A chat card for a page, mini app or drawing shows the top of it. Orbit takes that picture once per version, the first time a
card asks, and keeps it beside the version's file. The reader's device only ever loads an image.

The picture is taken by [Gotenberg](https://gotenberg.dev) (open source), a browser in a container of its own. It runs
pages that people and bots wrote, so how it is run matters.

## Running it

```sh
docker run -d --restart unless-stopped --memory 1g --network pictures --name artifact-pictures gotenberg/gotenberg:8.40.0 \
  gotenberg --api-timeout=20s --api-body-limit=25MB --api-disable-download-from --webhook-disable \
  --libreoffice-disable-routes --pdfengines-disable-routes --chromium-deny-private-ips \
  --chromium-max-concurrency=2 --chromium-max-queue-size=20 --chromium-restart-after=50
```

Then give Orbit its address: `ARTIFACT_PICTURES_URL=http://artifact-pictures:3000`. Without it, cards have no picture and
nothing else changes.

## Rules

- **Its own network.** Only Orbit and this container are on it. It must not reach the database, Redis or any other service:
  `--chromium-deny-private-ips` stops a page's requests, but not a call connection (WebRTC), which only the network stops.
- **No public address.** If it must have one, start it with `--api-enable-basic-auth`
  (`GOTENBERG_API_BASIC_AUTH_USERNAME`, `GOTENBERG_API_BASIC_AUTH_PASSWORD`) and put them in the address Orbit is given:
  `https://name:password@host`.
- **Keep the memory limit** and the version pinned; move the version up for its security fixes.
- **Internet out** is needed for the fonts and code libraries a page may load. Without it those pages are pictured without them.
