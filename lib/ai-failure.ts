/**
 * Why a reply failed, as the bot server says it on the usage report, so the cause can be read in Orbit and not only in a server log.
 * A word from this list and the model's name, never the provider's own words (they can quote what was said). Kept on rows where a call
 * failed for good: a failed reply, and a reply that was counted but whose follow-up call failed.
 */
export const AI_FAILURE_REASONS = [
  'key_turned_down',
  'out_of_credit',
  'model_not_found',
  'model_refused',
  'model_no_tools',
  'too_long',
  'busy',
  'cut_off',
  'other',
] as const;
export type AiFailureReason = (typeof AI_FAILURE_REASONS)[number];

/** A model's name and nothing else: an address or a key typed where a model goes is dropped. */
const MODEL_NAME = /^~?[\w.\-:/@+]{1,99}$/;
/** An address, a path, a host, an email, `user:password@host`, or the way the common providers start a key. */
const NOT_A_MODEL =
    /:\/\/|@[\w-]+\.[a-z]{2,}|:[^/]*@|^(?:sk|pk|rk|gh[pousr])[-_]|^AIza|^[./]|^~[./]|\.\.|^localhost\b|^\d{1,3}(?:\.\d{1,3}){3}|^[\w-]+(?:\.[\w-]+)+:\d{2,5}(?:\/|$)|^[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|io|ai|dev|app|co|cloud|local|internal|lan)(?:[/:]|$)|^(?:gsk|xai|hf|r8|pplx|nvapi)[-_]|^(?:AKIA|ASIA)[A-Z0-9]{12}|^eyJ|[a-z0-9]{24,}|^[\w-]+:\d{2,5}(?:\/|$)|^[\w.-]+:\d\/|^[a-z]:\/|^[^/]*\.[^/]*\/|(?:^|\/)(?:home|Users)\/|\.[a-z]{2,}$/i;
/**
 * The families of model the providers sell. A name must hold one, so that a key or a host no rule above knows is dropped too. A name
 * outside them is left out: the row still says why the call failed.
 */
const MODEL_FAMILY =
    /(?:^|[^a-z])(?:gpt|chatgpt|o[1-9](?![a-z0-9])|claude|sonnet|opus|haiku|gemini|gemma|llama|codellama|tinyllama|llava|mistral|mixtral|ministral|magistral|devstral|codestral|leanstral|pixtral|voxtral|deepseek|qwen|qwq|kimi|moonshot|glm|grok|command|compound|phi|minimax|nova|sonar|nemotron|whisper|tts|orpheus|bulbul|flux|dall-e|embed|rerank|bge|hermes|jamba|mimo|doubao|hunyuan|ernie|granite|falcon|olmo|starcoder|smollm|minicpm|moondream|vicuna|zephyr|wizardlm|dolphin|mythomax|magnum|muse|reka|lfm|sarvam|allam|palmyra)/i;

function modelName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return MODEL_NAME.test(name) && !NOT_A_MODEL.test(name) && MODEL_FAMILY.test(name) ? name : null;
}

/**
 * The columns a usage row keeps about a failure. A call that worked keeps neither. A counted reply keeps them only when the bot server
 * said a later call of it failed. A bot server from before this sends neither, and its
 * failed rows read as "no cause saved"; a word this Orbit does not know reads as `other`, so a newer bot server never loses the fact.
 */
export function readFailureFacts(body: { error?: unknown; errorReason?: unknown; model?: unknown }): {
  errorReason: AiFailureReason | null;
  model: string | null;
} {
  if (body.error !== true && !body.errorReason) return { errorReason: null, model: null };
  const said = body.errorReason;
  const errorReason = typeof said !== 'string' || !said ? null : (AI_FAILURE_REASONS as readonly string[]).includes(said) ? (said as AiFailureReason) : 'other';
  return { errorReason, model: modelName(body.model) };
}
