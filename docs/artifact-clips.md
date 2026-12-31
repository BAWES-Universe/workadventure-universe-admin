# Silent app clips

A shared app that has been unchanged for at least a minute can have one silent clip. The queue hands the recording service the same policy-wrapped HTML and bounded local media as the still. It starts a fresh browser in a fresh temporary directory. A saved plan can contain ten taps or keys over ten seconds in a 640 × 384 window. Without one, it tries Start or Play in English and Arabic, then a few ordinary game controls. The result is the four seconds with the most movement, at 480 × 288 and 15 frames per second. Static, short and flashing results keep the still. Orbit makes two sizes of each of three moments for the owner.

## Owner installation

Use the service host with Docker 25 or newer, the installed `runsc` runtime and the same network prerequisites as [artifact pictures](artifact-pictures.md). Keep the picture service unchanged. Reserve **clips** at `172.30.98.0/24`, with the worker at `.10` and its relay at `.5`. Check that this address range and the container and network names are free before first use. Commands below start at the repository root. Use a root shell on that host.

1. Build and install the shared launch files. Do this again only when upgrading those files.

   ```sh
   docker build -t orbit/artifact-clips:1 services/artifact-clips
   install -m 755 services/preview-host/preview-up /usr/local/sbin/preview-up
   install -m 644 services/preview-host/preview-relay.py /usr/local/lib/preview-relay.py
   install -m 644 services/preview-host/preview-resolv.conf /usr/local/lib/preview-resolv.conf
   install -m 644 services/preview-host/*.service /etc/systemd/system/
   systemctl daemon-reload
   ```

2. On first use, create `/etc/orbit-preview-host.env` with `PUBLIC_IPV4="..."` containing **all** the host's public IPv4 addresses separated by spaces. Keep it current. Create a distinct password without printing it.

   ```sh
   (umask 077; set -C; printf 'CLIP_USER=orbit\nCLIP_PASSWORD=%s\n' "$(openssl rand -hex 24)" > /etc/artifact-clips.env)
   ```

3. Only systemd starts the worker. The launcher installs the picture firewall rules on its separate bridge before each start. Browser requests are limited to the job files, data and blob URLs, and HTTPS on cdn.jsdelivr.net, unpkg.com, cdnjs.cloudflare.com, fonts.googleapis.com and fonts.gstatic.com. The worker takes one recording at a time and stops a job after 45 seconds. Docker never restarts it directly. The forwarder accepts traffic on the existing Orbit network and goes only to the worker. **Do not** attach Orbit to the new bridge, expose a port, or mount a host volume in the worker.

   ```sh
   systemctl enable --now orbit-preview@artifact-clips orbit-relay@artifact-clips
   systemctl is-active orbit-preview@artifact-clips orbit-relay@artifact-clips
   docker inspect --format '{{.HostConfig.Runtime}} {{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}}' artifact-clips
   docker exec artifact-clips getent hosts cdn.jsdelivr.net
   ```

   Require active units, `runsc`, 1073741824 bytes, 1500000000 nanocpus, 512 processes, ALL capabilities dropped, no new privileges, and an address for cdn.jsdelivr.net. Without that address, apps that load their code from the web are recorded as their own error screen. Recheck after a planned host restart.

4. Before connecting Orbit, run the synthetic samples with the worker otherwise idle. These only use local scripts and files.

   ```sh
   docker exec artifact-clips node checks.mjs --capture
   ```

   Expect seven passing checks, including an Arabic Start button, a WebGL sample, no motion and flashing. Next, in a sandbox using these same host rules and a test Orbit, use a new app whose animation depends on a pinned library at one of the permitted hosts. Verify the title still, four seconds of movement, three moments and zero sound tracks. A fixture with the library included locally cannot establish that result. Confirm with the host operator that the network rules remain in force before proceeding.

5. Configure `ARTIFACT_CLIPS_URL=http://orbit:<password>@artifact-clips:3000` in Orbit's runtime secrets only. Read the password from the file created in step 2. Keep the URL out of build arguments, screenshots and logs. Leave it absent where the worker has not been installed. Check a new shared app after one minute and a private app, which must have no recording. A missing clip leaves the still and opening the app works as before.

## Local checks

Run `npm test -- --runInBand __tests__/lib/artifact-clip.test.ts` from the Orbit root. In `services/artifact-clips`, use `npm ci --ignore-scripts` and `npm test` for the service checks. Use the additional capture command in step 4 for the browser and encoder. The service uses Playwright Core (Apache-2.0), Chromium (BSD and bundled component licenses), FFmpeg with libx264 (GPL), and Noto fonts (OFL). The browser and encoder run as separate processes in the worker image.
