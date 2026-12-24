import { NextRequest, NextResponse } from 'next/server';
import type { Capabilities } from '@/types/workadventure';
import { reportFailure } from '@/lib/report-failure';

/**
 * GET /api/capabilities
 * 
 * Public endpoint (no authentication required).
 * Called by WorkAdventure during startup to discover API capabilities.
 * 
 * This endpoint is intentionally public because:
 * - It's called during WorkAdventure startup before authentication is established
 * - It's used for API discovery to determine what features are supported
 */
export async function GET(request: NextRequest) {
  try {
    const capabilities: Capabilities = {
      "api/woka/list": "v1",
      "api/woka/mine": "v1",
      "api/companion/list": "v1",
      "api/save-name": "v1",
      "api/save-textures": "v1",
      "api/save-companion-texture": "v1",
    };
    
    return NextResponse.json(capabilities);
  } catch (error) {
    console.error('Error in /api/capabilities:', error);
    reportFailure('api/capabilities', 'Error in /api/capabilities', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

