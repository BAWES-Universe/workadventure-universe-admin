/** The one set of words for a code that is wrong, used, old or ended: nobody learns which it was. */
export const BAD_CODE = 'That didn’t work. Check the digits on the device, or start again on the device.';
export const TOO_MANY = 'Too many tries. Wait a few minutes.';
/** The one answer a device gets when its link is over or was never there. A device forgets its link on it. */
export const DEVICE_REFUSED = 'Refused';

export type Refusal = { ok: false; status: number; error: string; code?: 'sign_in_again' | 'not_allowed' | 'bad_code' | 'too_many' };

export const badCode: Refusal = { ok: false, status: 404, error: BAD_CODE, code: 'bad_code' };
export const tooMany: Refusal = { ok: false, status: 429, error: TOO_MANY, code: 'too_many' };
export const notAllowed: Refusal = { ok: false, status: 403, error: 'Devices can’t be linked on this account yet.', code: 'not_allowed' };
export const deviceRefused: Refusal = { ok: false, status: 401, error: DEVICE_REFUSED };
/**
 * The caller is not the gateway, or did not send what the gateway sends. Deliberately not `deviceRefused`: a device
 * forgets its link when it is refused, so a gateway with a wrong setting must never be able to look like that.
 */
export const notGateway: Refusal = { ok: false, status: 403, error: 'Not the gateway' };
export const badRequest: Refusal = { ok: false, status: 400, error: 'Bad request' };
/** A sealed device's link is over, or was never made. The only answer it forgets its link on. */
export const linkOver: Refusal = { ok: false, status: 410, error: 'Over' };
/** A sealed device asks, and Orbit has no name set that its signatures could be checked against. */
export const notSetUp: Refusal = { ok: false, status: 503, error: 'Not set up' };
/** A challenge that ran out or was used: nothing is wrong with the link, the device signs a new one. */
export const staleChallenge: Refusal = { ok: false, status: 409, error: 'Challenge used or run out' };
/** Firmware older than the device's lowest allowed one: the link stays, the device needs an update. */
export const oldFirmware: Refusal = { ok: false, status: 426, error: 'Update needed' };
export const noDevice: Refusal = { ok: false, status: 404, error: 'Device not found' };
