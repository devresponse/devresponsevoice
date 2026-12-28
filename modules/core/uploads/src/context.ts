// How this package's routes and jobs reach their own service among the server's `Services`
// (AGENTS.md "Services"; factories.ts builds it).

import { domain, type Services, ServicesMissingError } from '@devresponse/voice-api-kit';
import { Uploads } from './service.ts';

/**
 * The `uploads` service as this package's routes and jobs need it: with create, complete and the
 * cleanup, which the UploadService interface leaves out. Throws when the server wired something else.
 */
export function uploadsOf(services: Services): Uploads {
  const found = domain(services, 'uploads');
  if (!(found instanceof Uploads)) {
    throw new ServicesMissingError(
      'the "uploads" service is not Uploads: wire createUploadService (modules/core/uploads README)',
    );
  }
  return found;
}
