# Linking a device to a person's Bricks

A small device (first: a board with a round screen) is linked to a person once, and that person picks which of their
Bricks live on it. The flow is a device authorization grant ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)) with a
key pair made on the device.

**Only accounts on one of two lists may link a device, and both are empty by default.** `BRICK_DEVICE_TEST_ACCOUNTS`
holds made-up accounts. `BRICK_DEVICE_ACCOUNTS` holds real accounts on their owner's own boards, whose links open only
with the owner's OK on the phone (below). No real account goes on it until that is proven on a board (part 7 of the
device link contract). Both lists are removed with that step.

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

`POST /api/devices/gateway/{challenge,start,state,confirm,signin,device,request}`, called by the device gateway only, with
`Authorization: Bearer <BRICK_DEVICE_GATEWAY_TOKEN>`. That token opens these routes and nothing else. Every body is JSON;
`address` is the device's network address as the gateway saw it, for rate limits.

The key is ECDSA P-256. `publicKey` is its SPKI DER in base64url. A signature is DER, base64url, over these lines joined
with `\n`:

| Call      | Lines signed                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `start`   | `universe-device:v1`, `start`, challenge, publicKey, model, firmwareVersion                             |
| `confirm` | `universe-device:v1`, `confirm`, deviceCode, answer (`link`/`refuse`), approval, nextDigest             |
| `signin`  | `universe-device:v1`, `signin`, challenge, publicKey, firmwareVersion, digest of `secret`, nextDigest   |

`device` takes `{ token }` and answers `{ name, linkNumber, seats }`: what a connected device shows now, or
`{ waiting: true, asking, linkNumber }` while the link waits for its owner's OK.

`approval` comes from `state` and stands for what the screen shows. A token lasts an hour and carries the device's link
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
| `423`  | The link waits for its owner's OK: nothing is forgotten                                          |
| `429`  | Too many tries                                                                                   |

## The changing secret

A second proof next to the key, so that a copied key is noticed. It finds a copy; it does not prevent one, and the first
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

## The owner's OK after a restart

What a board stores opens nothing by itself. At each start it makes a second P-256 key pair, the session key, keeps it
in working memory only, and sends it with `signin` and with the press that links (`sessionKey`, `sessionSignature`).

| Signature          | Key     | Lines signed                                                               |
| ------------------ | ------- | -------------------------------------------------------------------------- |
| `signature`        | stored  | the lines in the table above, with `sessionKey` added as the last line     |
| `sessionSignature` | session | `universe-device:v1`, `session`, challenge or deviceCode, publicKey, sessionKey |

- A link **needs the OK** once it has signed in with a session key, and always when its owner is not a test account.
- Such a link takes no `signin` and no press without a session key: `426`, nothing changes and the device is told to
  update. So an older or altered board cannot link, or sign in, the old way.
- While it waits, `signin` and `confirm` answer `{ token, expiresAt, linkNumber, waiting: true }`, with no name and no
  Bricks. That token opens only `request`, and `device` to see where things stand.
- `request` takes `{ token, address? }` and answers `{ open: false, code, expiresIn }`: four digits for the device's
  screen. One push and one notice go to the owner per request, "started again", or "needs your OK" when the same
  run asks again. A tap on the push opens the device's page (`<play>/#my-device={id}`, which the game reads). Asked again while it is pending, it gives new digits for
  the same request. A device may ask ten times in ten minutes.
- The owner types the digits into their signed-in phone (`POST /api/me/devices/{id}/open` `{ code }`). Five wrong tries
  end the request, and it ends by itself after ten minutes. The digits are shown only on the device.
- The press that links counts as the first OK: its owner typed the six digits from that screen minutes before.
- A second device with a copy of the stored key and secret can sign in and ask, and ends no open session by doing so.
  It does move the changing secret on: the real device's next sign-in then ends the link for both, and the owner is told
  by a notice and a push (not in a chat: Orbit writes none).
- The OK is for that session key alone. It ends after 24 hours, on Disconnect, when the link number goes up (a Brick
  taken off), or when another session of the device is let in (no message of its own: the owner has just answered the one that asked). Sleep keeps the session key.
- Nothing of a session is stored but digests of the session key and of the digits.

Every answer of the device routes carries `sessions: true`. The gateway acts on none without it for a device that sends a
session key: it says `busy` and, before a sign-in or a press, does not call. So a gateway in front of an Orbit from before
this (wrong order, or rolled back) makes no device forget its link.

## Owner routes

Signed-in person, their own devices only: `GET /api/me/devices`, `PATCH|DELETE /api/me/devices/{id}`,
`POST /api/me/devices/{id}/open`, `POST /api/me/devices/pairing/{open,digits,approve,status,cancel}`, `POST /api/me/devices/confirm` and `confirm/finish`,
`GET /api/me/devices/confirm/callback`. Screens: You → Your devices, and
`/admin/devices/link`.

## Trying it without a board

`scripts/device-test.mjs` acts as the device and the gateway against a test server with a test account.
