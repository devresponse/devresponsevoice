// The connectors for Claude on the edge (design 10.11; packages/connector), in front of the API. They
// are their own MCP servers, not routes of /v1: they call the API in this process as any client does.

import type { ApiApp } from '@devresponse/voice-api-kit';
import { type Connector, createConnector } from '@devresponse/voice-connector';
import type { Logger } from '@devresponse/voice-core';
import type { OrgApiEnvValues } from '@devresponse/voice-org-api';
import type { AppConfig } from './app.ts';

/**
 * The connectors, or null when this environment can't serve them: they need Voice's own public origin,
 * which is part of every token's audience, and the kit's platform client, which exchanges the tokens.
 */
export function connectorFromConfig(
  config: AppConfig & OrgApiEnvValues,
  api: ApiApp,
  logger: Logger,
): Connector | null {
  const { VOICE_PUBLIC_ORIGIN, KIT_PLATFORM_CLIENT_ID, KIT_PLATFORM_CLIENT_SECRET } = config;
  if (
    VOICE_PUBLIC_ORIGIN === undefined ||
    KIT_PLATFORM_CLIENT_ID === undefined ||
    KIT_PLATFORM_CLIENT_SECRET === undefined
  ) {
    logger.info('the connectors for Claude are off: VOICE_PUBLIC_ORIGIN and the kit platform client must be set');
    return null;
  }
  return createConnector({
    api,
    logger,
    kitUrl: config.KIT_URL,
    publicOrigin: VOICE_PUBLIC_ORIGIN,
    uiOrigin: config.VOICE_UI_ORIGIN,
    clientId: KIT_PLATFORM_CLIENT_ID,
    clientSecret: KIT_PLATFORM_CLIENT_SECRET,
  });
}

/** The edge's fetch with the connectors' paths served first. */
export function withConnector(
  fetch: (request: Request) => Response | Promise<Response>,
  connector: Connector | null,
): (request: Request) => Response | Promise<Response> {
  return connector === null ? fetch : (request) => connector.handle(request) ?? fetch(request);
}
