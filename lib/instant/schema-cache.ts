/**
 * Each tool's description and inputs as last read from the provider, so a listing does not ask again every time. A tool is dropped
 * from here the moment a run of it is refused or the price check finds it gone, so it is read live before it is offered again.
 */
export const SCHEMA_TTL_MS = 60 * 60 * 1000;

export const toolSchemas = new Map<string, { at: number; description: string | null; inputSchema: unknown }>();
