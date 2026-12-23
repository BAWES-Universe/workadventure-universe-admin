/** The one set of words for a code that is wrong, used, old or ended: nobody learns which it was. */
export const BAD_CODE = 'That didn’t work. Check the digits on the device, or start again on the device.';
export const TOO_MANY = 'Too many tries. Wait a few minutes.';
/** The one answer a device gets for anything Orbit will not do for it. */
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
export const noDevice: Refusal = { ok: false, status: 404, error: 'Device not found' };
