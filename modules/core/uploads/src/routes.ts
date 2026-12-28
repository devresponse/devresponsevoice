// POST /v1/uploads and POST /v1/uploads/{id}/complete (design 10.4 "Uploads", 10.9 "Signed uploads"
// steps 1-4). The catalog's own route objects carry the schemas and the group's scope: either
// manager key; the kind then needs its own (UPLOAD_KIND_PERMISSIONS), checked here with
// `extraPermissionAllowed`, so `DR-Act-As` with `voice.ops.manage` stands in for it (10.4).

import { createRouter, files, services } from '@devresponse/voice-api-kit';
import {
  DomainError,
  extraPermissionAllowed,
  UPLOAD_KIND_PERMISSIONS,
  type UploadKind,
  type VoicePermission,
} from '@devresponse/voice-contracts';
import { uploadsOf } from './context.ts';
import { rejectionMessage } from './service.ts';

export const routes = createRouter();

/** Whether the request may manage uploads of the kind (UPLOAD_KIND_PERMISSIONS). */
function mayUse(caller: { permissions: readonly VoicePermission[] }, actAs: boolean, kind: UploadKind): boolean {
  return extraPermissionAllowed(caller.permissions, UPLOAD_KIND_PERMISSIONS[kind], { actAs });
}

routes.openapi(files.createUpload, async (c) => {
  const body = c.req.valid('json');
  if (!mayUse(c.get('caller'), c.get('actAs'), body.kind)) {
    throw new DomainError('not_allowed', `A ${body.kind} upload needs ${UPLOAD_KIND_PERMISSIONS[body.kind]}.`);
  }
  const created = await uploadsOf(services(c)).create(c.get('orgId'), {
    kind: body.kind,
    fileName: body.file_name,
    contentType: body.content_type,
    sizeBytes: body.size_bytes,
  });
  return c.json(
    {
      upload: created.upload,
      put_url: created.putUrl,
      put_headers: created.putHeaders,
      put_expires_at: created.putExpiresAt.toISOString(),
    },
    201,
  );
});

routes.openapi(files.completeUpload, async (c) => {
  const { id } = c.req.valid('param');
  const done = await uploadsOf(services(c)).complete(c.get('orgId'), id, (kind) =>
    mayUse(c.get('caller'), c.get('actAs'), kind),
  );
  // The upload is rejected and that is committed; the answer says why, without the file name
  // (QUESTIONS.md Q8). Completing it again answers conflict.
  if (done.outcome === 'rejected') throw new DomainError('invalid_input', rejectionMessage(done.reason));
  return c.json(done.upload, 200);
});
