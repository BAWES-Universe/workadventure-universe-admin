/** Existing MCP token and registration request deadline, shared by OAuth checks and refresh. */
export const MCP_REQUEST_TIMEOUT_MS = 10_000;
/** Existing lifetime of a sign-in state, also used for the preceding check ticket. */
export const OAUTH_STATE_SECONDS = 600;
/** Existing connection-test response limit, shared with own connections. */
export const MAX_STREAM_BYTES = 2 * 1024 * 1024;
