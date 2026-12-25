import { botFileRoute, fingerprintSchema } from '@/lib/bot-files-http';
import { keepFingerprint } from '@/lib/bot-files';

export const runtime = 'nodejs';

/**
 * POST /api/bot-files/fingerprint
 * Keeps the SHA-256 of a file's content, so the Drive's "Free up space" can tell a second copy from another file
 * (approved item 28). The bot server sends it after the file is on the list.
 *
 * Auth: BOT_SERVICE_TOKEN (the admin token also works). Body: { botId, person, chat, ref, sha256 }
 * Response: { file, hidden }
 */
export const POST = botFileRoute('POST /api/bot-files/fingerprint', fingerprintSchema, (body, ctx) => keepFingerprint(body, ctx));
