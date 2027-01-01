# First-page file previews

The sender of an unencrypted file can ask for one small picture. Readers of chat files never request conversion. A Drive owner can request a preview of a live file in their own list. For Office files, the service draws page one in a separate container. A Drive HTML file uses the existing picture renderer, with the page policy and no media. Chat HTML keeps its current card. A file without a preview still opens normally.

## Request and lifetime

`POST /api/bricks/drive/preview` requires a signed-in account and multipart fields `file`, `encrypted=false`, plus either `sending=true` for an outgoing unencrypted file or `driveId` for a Drive row. A success is a private, non-cacheable 740 × 444 WebP of at most 100,000 bytes. A missing service or a file that cannot be previewed gives 204. The client decides whether to send anything at all. It must never upload a decrypted chat file. The timeout for attaching a sender thumbnail is two seconds, including transfer. A cold conversion may miss that window.

Bot file writers must carry `fromEncryptedChat: true` for any file that came from an encrypted chat, including a newly uploaded copy under another name. The existing Drive writers are direct Brick transfers. The database keeps the mark on moves and gives it to every copy of the same file that owner has, earlier ones included, whether a row names the file by its id, its link or its fingerprint. A deleted file keeps its whole row in the bin. The two Drive lists expose the mark so the game can keep processing local. Orbit checks again before conversion and delivery, by fingerprint, against that owner's marked files and the ones in the bin. While one of those has no fingerprint, that owner gets no server preview. A sender with an unknown chat encryption state must skip the request.

Postgres schedules an `office` reservation for a conversion or a `still` reservation for Drive HTML. Only the waiting request holds the file. Nothing in the queue stores file contents. A lost connection needs another request, and a timer clears abandoned reservations after three minutes. No file is added to Drive and no usage is billed.

## Owner installation

1. Apply the picture queue migration first and then `20261230211000_file_previews`, `20261230212000_bot_files_owner_index` and `20261230213000_file_origin_copies` through the repository's normal migration process. Confirm `bot_files.from_encrypted_chat` exists and the release manifest matches. Keep Office routes disabled in the existing picture service.
2. Install the shared startup files in [the clip service guide](artifact-clips.md) step 1. You only need the scripts and systemd units for the converter. The dedicated, internal `converter` network uses `172.30.97.0/24`, with the worker at `.10` and the one-way forwarder at `.5`. Confirm these names and addresses are free. Use a root shell on the service host from the repository root. Create the password file only on the first installation.

   ```sh
   docker build -t orbit/file-converter:1 services/file-converter
   (umask 077; set -C; printf 'GOTENBERG_API_BASIC_AUTH_USERNAME=orbit\nGOTENBERG_API_BASIC_AUTH_PASSWORD=%s\n' "$(openssl rand -hex 24)" > /etc/file-converter.env)
   systemctl enable --now orbit-preview@file-converter orbit-relay@file-converter
   systemctl is-active orbit-preview@file-converter orbit-relay@file-converter
   docker network inspect -f '{{.Internal}}' converter
   docker inspect --format '{{.HostConfig.Runtime}} {{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}}' file-converter
   ```

3. Expect active units, internal networking set to true, `runsc`, 1073741824 bytes, 1500000000 nanocpus, 512 processes, ALL capabilities dropped and no new privileges. The launcher installs the dedicated CONVERTER chain before starting the worker. Only established replies are allowed out. The engine and rasterizer talk over loopback or a pipe. Orbit remains on its own network. Never publish this port or mount host storage into the worker. Recheck these settings after a planned restart.
4. On the idle service, run `docker exec file-converter python3 -B /opt/checks.py` followed by `docker exec file-converter python3 -B /opt/checks.py --live`. Expect three tests and a successful RTF first page. Confirm the host isolation and test genuine legacy .doc and .ppt examples with tables, shapes and Arabic. Compare the previews to the originals. The earlier design trial lost some tables and shapes.
5. Only then add `FILE_CONVERTER_URL=http://orbit:<password>@file-converter:3000` to Orbit runtime secrets. Leave it absent wherever the container is unavailable. Verify an unencrypted send, a Drive preview and a local-only encrypted send and read with the Game client. Verify a copied or restored marked file never requests a server preview.

The converter uses the [Gotenberg 8 conversion API](https://gotenberg.dev/docs/8.x/convert-with-libreoffice/convert-to-pdf), LibreOffice and Poppler's pdftoppm. A local Python standard-library wrapper sets `nativePageRanges=1-1`, renders only the first PDF page and passes only its pixels to Orbit. No browser route is enabled in this container.
