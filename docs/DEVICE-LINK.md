# Linking a device to a person's Bricks

A small device (first: a board with a round screen) is linked to a person once, and that person picks which of their
Bricks live on it. The flow is a device authorization grant ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)) with a
key pair made on the device.

A device has one of two kinds of key, and the key itself says which:

- **`ES256`** (ECDSA P-256), kept by the device's software. For test accounts only. It proves itself with a changing
  secret next to the key.
- **`PS256`** (RSA 3072), sealed by the device's chip, one key for the device's whole life. Its link lasts: see
  "A sealed key".

**Who may link** is set by two lists, both empty by default, which means nobody. An account named in
`BRICK_DEVICE_TEST_ACCOUNTS` may link either kind. Any other account may link only a `PS256` key whose SHA-256 is in
`BRICK_DEVICE_SEALED_KEYS`. That SHA-256 is of the public key's base64url text as the device sends it, not of the DER bytes:
`printf %s "$PUBLIC_KEY" | sha256sum`. Entries are comma separated, and one that isn't 64 hex characters is ignored.
The lists are checked when the link's address is opened, at the press, and at each sign-in of
a sealed device: a key taken off stops working within the hour, and the device keeps its link.

## The link

1. The device asks for a challenge, signs it with its key and starts a link. It shows a QR code and six digits.
2. The owner opens the link (the QR code), signed in. The secret is after the `#`, so it is in no server's address log.
3. The owner types the six digits from the device's screen, picks Bricks and names the device. A sign-in older than a day
   is asked to sign in again, when the link opens and again at approval (see "Signing in again").
4. The device shows "Link to <name>?" with the Bricks, and the phone says which words to look for. A name outside
   printable ASCII, or none, is shown on both as "account" and a four-letter code made for this link. A press on the
   device, signed by its key, links it.

A link lasts ten minutes, is used once, and ends after five wrong tries. Wrong, used and old codes get the same answer.
Cancel answers with where the link ended up: a press on the device that came first is shown, with Disconnect. The page
says nothing was linked only when the link's record says so; when the record is gone it says it couldn't confirm, and
points to Your devices.

## Signing in again

The sign-in's age comes from the sign-in service's `auth_time`. When it is old or missing, the page opens a window that
signs in at the service with `prompt=login` and `max_age=0`, and Orbit reads `auth_time` from the signed ID token. The
window hands the page a one-time proof, which counts only from the session that asked.

**Before this works on a server, add `<Orbit address>/api/me/devices/confirm/callback` to the redirect addresses of
Orbit's sign-in client.**

## Device routes

`POST /api/devices/gateway/{challenge,start,state,confirm,signin,bye,device}`, called by the device gateway only, with
`Authorization: Bearer <BRICK_DEVICE_GATEWAY_TOKEN>`. That token opens these routes and nothing else. Every body is JSON;
`address` is the device's network address as the gateway saw it, for rate limits.

`publicKey` is the key's SPKI DER in base64url. An `ES256` signature is DER, base64url, over these lines joined with
`\n`:

| Call      | Lines signed                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `start`   | `universe-device:v1`, `start`, challenge, publicKey, model, firmwareVersion                             |
| `confirm` | `universe-device:v1`, `confirm`, deviceCode, answer (`link`/`refuse`), approval, nextDigest             |
| `signin`  | `universe-device:v1`, `signin`, challenge, publicKey, firmwareVersion, digest of `secret`, nextDigest   |

`device` takes `{ token }` and answers `{ name, linkNumber, seats }`: what a connected device shows now.

`approval` comes from `state` and stands for what the screen shows. If a picked Brick stops being the owner's before the press, the link ends for the device and the phone alike. A token lasts an hour and carries the device's link
number; it stops working when that number goes up (disconnect, a new link, a Brick leaving the device or its owner).
A refused token is not the end of the link: the device signs in again, and only a refused sign-in means it is over.

A device forgets its link when it is refused, so `401 Refused` is answered only when the link is over, the key is
unknown or the signature is wrong. Everything else leaves the link as it was:

| Status | Meaning                                                                                          |
| ------ | ------------------------------------------------------------------------------------------------ |
| `409`  | The challenge ran out or was used: sign a new one                                                |
| `426`  | The firmware is older than this device's lowest allowed version: the device needs an update      |
| `400`  | A malformed body or value, or a next digest equal to the secret's own                            |
| `403`  | The gateway's own token is wrong or missing                                                      |
| `429`  | Too many tries                                                                                   |

## A sealed key

The key is RSA with 3072 bits and the exponent 65537 (`publicKey` is 563 characters). A signature is RSASSA-PSS with
SHA-256, MGF1 with SHA-256 and a salt of exactly 32 bytes, in base64url (512 characters). The signed lines start with
their own first line and name the server: `universe-device:v2`, the purpose, the server name, then the values. The server
name is the host the device connects to, in lower case without a port. The device takes it from its built-in address and
Orbit from `BRICK_DEVICE_HOST`, never from a message. With `BRICK_DEVICE_HOST` empty, these devices get `503`.

| Call      | Values signed                                                                 |
| --------- | ----------------------------------------------------------------------------- |
| `start`   | challenge, publicKey, model, firmwareVersion                                  |
| `confirm` | deviceCode, answer (`link`/`refuse`), approval, digest of the link secret (empty for refuse) |
| `signin`  | challenge, publicKey, firmwareVersion, digest of the link secret              |
| `bye`     | challenge, publicKey, digest of the link secret of the link that is over      |

**The link secret** is made by the device at the press on Link (`nextDigest` of `confirm` is its digest) and never
changes while that link lasts. `signin` sends it as `secret`, with `nextDigest` an empty string.

`signin` answers, checked in this order:

| Case                                                     | Answer        | The device                     |
| -------------------------------------------------------- | ------------- | ------------------------------ |
| Wrong shape, or `BRICK_DEVICE_HOST` empty                | `400` / `503` | waits and tries again          |
| Bad signature                                            | `401`         | keeps the link and tries again |
| Too many tries, or the challenge is used or ran out      | `429` / `409` | as for `ES256`                 |
| No such device, the link ended, or another link's secret | `410 Over`    | **forgets the link**           |
| The key is not allowed                                   | `401`         | keeps the link and waits       |
| Firmware too old                                         | `426`         | keeps the link and updates     |
| All good                                                 | `200`         | is on                          |

Only `410 Over` makes a sealed device forget. A wrong secret never ends or changes the current link.

`bye` (`POST /api/devices/gateway/bye`, `{ publicKey, challenge, link, signature }`) is what a device sends after Unlink.
`link` is the digest of the old link's secret. The link ends only if it is the current one. The answer is `{}` either way,
also for a key Orbit has never seen. A request that can't be taken is refused first: a bad signature `401`, a used or
expired challenge `409` (ask for a new one and sign again), too many tries `429`, and no `BRICK_DEVICE_HOST` `503`.

A sealed key may `start` while Orbit still has a link for it (a device that was wiped holds none to sign in with). The
old link stays until the press on the device, which ends it and makes the new one in one step.

An owner is told, by a notice on Orbit home and a push, when their link ends this way without their phone:

- `bye` ended it: "<name> was unlinked".
- The press linked the device to another account: "<name> was linked to another account". It never says whose.

Nothing is sent when the same owner links it again, when the owner pressed Disconnect, or when an ended link is tried
again.

## The changing secret

For `ES256` only. A second proof next to the key, so that a copied key is noticed. It finds a copy; it does not prevent one, and the first
use of a copy is not stopped.

- The device makes each secret itself: 32 random bytes in base64url (43 characters). A digest is the lowercase hex
  SHA-256 of that text. Orbit keeps the digests of the current and the previous secret, never a secret.
- The device stores the next secret **before** it sends `confirm` or `signin`, and drops the old one only after the
  answer.
- `confirm` with `link` sends `nextDigest`, which becomes the current one. With `refuse`, `nextDigest` is empty.
- `signin` sends `secret` and `nextDigest`. The current secret rotates. The previous secret with the same `nextDigest`
  as before is a lost answer and gets the same result, at any later time. Anything else with a good signature means two
  holders of one key: the link ends and the owner is told.

A device whose `confirm` answer got lost asks `state`, sees `linked`, and signs in with its key and that secret. After
the ten minutes `state` says `ended`; signing in still works if it was linked.

## Talking

One turn: hold, speak, let go. The board names it `dev:<22 characters>` (16 random bytes in base64url). Orbit puts the
device and the seat in front of it, so the turn is one turn however often it is sent.

| Route                                  | Caller     | Body                                          | Answer                                              |
| -------------------------------------- | ---------- | --------------------------------------------- | --------------------------------------------------- |
| `POST /api/devices/gateway/turn`       | gateway    | `{ token, seat, turn, contentHash, seconds }` | `{ ticket, expiresAt, longestSeconds }` or `{ reason }` |
| `POST /api/devices/gateway/turn-live`  | gateway    | `{ token, turn }`                             | `{ live }`                                          |
| `POST /api/devices/turns/redeem`       | bot server | `{ ticket }`                                  | person, Brick, device, turn id, content hash, seconds, default voice |
| `POST /api/devices/turns/live`         | bot server | `{ turnId }`                                  | `{ live }`                                          |
| `POST /api/devices/turns/speak`        | bot server | `{ turnId, claim, seconds, payer }`           | `{ speak }`                                         |
| `POST /api/devices/turns/spoken`       | bot server | `{ turnId, claim, seconds, payer }`           | `{ recorded }`                                      |

- `contentHash` is the lowercase hex SHA-256 of the recording. `reason` is `no-brick`, `too-long` or `failed` (this turn
  id was used for other sound).
- A ticket is random, used once, lives 60 seconds, and Orbit keeps only its digest. Asking again for the same turn and
  the same bytes gives a new ticket for the same turn, never a second turn.
- The gateway asks `turn-live` before every state, caption and sound. It is `false` once the link number has gone up, or
  the seat no longer holds that Brick. When it can't be asked, nothing is sent.
- The bot server asks `live` before every step that costs something or leaves something behind, so a disconnect stops
  the work and not only what reaches the board.
- `speak` is yes once for a turn, so its sound is made once, also across a bot server restart. It carries the longest
  the sound may take and whose key makes it, under a random `claim` of the bot server's: when the answer is lost it asks
  again with the same one. `spoken` puts the seconds in the books once and ends the hold the voice reply kept on the
  month's speech; 0 puts nothing there and takes the claim back, also before the claim itself has arrived. A claim that is never reported stays counted against the month
  and is put in the books at that longest.
- A link can talk only when its owner approved it on the screen that says so (`speech` in the approval). A link made
  before that is disconnected and linked again to talk.
- A device turn is heard only by the listening the owner chose: when their own key can't be used, nothing hears it and
  Universe AI never pays in its place.
- The turn's cost and limits are a voice note turn's (`POST /api/voice-notes/turns` with `deviceId`). The words are
  kept there, encrypted, only until there is an answer. The record kept here holds no words and no sound, and is deleted
  after an hour, once any sound it claimed is in the books.
- A device turn is talk only: the bot server offers the model no tool, reads nothing the Brick remembers and keeps
  nothing of what was said.

## Owner routes

Signed-in person, their own devices only: `GET /api/me/devices`, `PATCH|DELETE /api/me/devices/{id}`,
`POST /api/me/devices/pairing/{open,digits,approve,status,cancel}`, `POST /api/me/devices/confirm` and `confirm/finish`,
`GET /api/me/devices/confirm/callback`. Screens: You → Your devices, and
`/admin/devices/link`.

## Trying it without a board

`scripts/device-test.mjs` acts as the device and the gateway against a test server with a test account. With `--sealed`
it makes a `PS256` key and needs `BRICK_DEVICE_HOST` set to the server's value.
