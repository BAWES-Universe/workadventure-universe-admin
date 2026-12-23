# Linking a device to a person's Bricks

A small device (first: a board with a round screen) is linked to a person once, and that person picks which of their
Bricks live on it. The flow is a device authorization grant ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)) with a
key pair made on the device.

**Only accounts named in `BRICK_DEVICE_TEST_ACCOUNTS` may link a device, and the setting is empty by default.** No real
account may link one until the device's key storage is proven on the board (part 7 of the device link contract). The
setting is removed with that step.

## The link

1. The device asks for a challenge, signs it with its key and starts a link. It shows a QR code and six digits.
2. The owner opens the link (the QR code), signed in. The secret is after the `#`, so it is in no server's address log.
3. The owner types the six digits from the device's screen, picks Bricks and names the device. A sign-in older than a day
   is asked to sign in again, when the link opens and again at approval.
4. The device shows "Link to <name>?" with the Bricks. A press on the device, signed by its key, links it.

A link lasts ten minutes, is used once, and ends after five wrong tries. Wrong, used and old codes get the same answer.

## Device routes

`POST /api/devices/gateway/{challenge,start,state,confirm,signin}`, called by the device gateway only, with
`Authorization: Bearer <BRICK_DEVICE_GATEWAY_TOKEN>`. That token opens these routes and nothing else. Every body is JSON;
`address` is the device's network address as the gateway saw it, for rate limits.

The key is ECDSA P-256. `publicKey` is its SPKI DER in base64url. A signature is DER, base64url, over these lines joined
with `\n`:

| Call      | Lines signed                                                                     |
| --------- | -------------------------------------------------------------------------------- |
| `start`   | `universe-device:v1`, `start`, challenge, publicKey, model, firmwareVersion      |
| `confirm` | `universe-device:v1`, `confirm`, deviceCode, answer (`link`/`refuse`), approval  |
| `signin`  | `universe-device:v1`, `signin`, challenge, publicKey, firmwareVersion            |

A device whose `confirm` answer got lost asks `state`, sees `linked`, and signs in with its key (`signin`), which gives
it its token and seats. After the ten minutes `state` says `ended`; signing in still works if it was linked.

`approval` comes from `state` and stands for what the screen shows. A token lasts an hour and carries the device's link
number; it stops working when that number goes up (disconnect, a new link, a Brick leaving the device or its owner).

## Owner routes

Signed-in person, their own devices only: `GET /api/me/devices`, `PATCH|DELETE /api/me/devices/{id}`,
`POST /api/me/devices/pairing/{open,digits,approve,status,cancel}`. Screens: You → Your devices, and
`/admin/devices/link`.

## Trying it without a board

`scripts/device-test.mjs` acts as the device and the gateway against a test server with a test account.
