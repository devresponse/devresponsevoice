// W1-APPT's routes (design 10.4 "Appointments", staff, availability rules and services), each implemented with the catalog's
// own route object, so its schema and scope stay as declared (packages/api-kit README, "Implementing
// a route"). Each handler's work runs as the appointments module (`scoped`, db.ts); /v1/messages and
// the contact PIN routes are the calls module's (@devresponse/voice-calls-messages).
// Setting `reminder_call` to true also needs `voice.outbound.manage`, and is refused under
// `DR-Act-As` (contracts APPOINTMENT_FIELD_EXTRA_PERMISSIONS, `extraPermissionAllowed`; Q242):
// staff acting for an organization read and write appointments but never turn on a reminder call.

import {
  ApiProblem,
  assertIfMatch,
  calls,
  createRouter,
  decodeCursor,
  encodeCursor,
  etagOf,
  fieldError,
  org,
  services,
} from '@devresponse/voice-api-kit';
import {
  APPOINTMENT_FIELD_EXTRA_PERMISSIONS,
  DomainError,
  extraPermissionAllowed,
  type StaffId,
  type VoicePermission,
} from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import {
  appointmentDetail,
  createAppointment,
  deleteAppointment,
  listAppointments,
  patchAppointment,
  requireAppointment,
} from './appointment-api.ts';
import { addStaff, removeAvailabilityRule, removeStaff, renameStaff } from './availability.ts';
import { scoped } from './db.ts';
import { depsFromServices } from './deps.ts';
import { registerServiceRoutes } from './service-routes.ts';
import {
  type CreatedPosition,
  createRule,
  isCreatedPosition,
  listRulePage,
  listStaffPage,
  patchRule,
  requireRule,
  requireStaff,
} from './staff-api.ts';

export const routes = createRouter();

/** Refuses `reminder_call: true` without its extra permission (10.4; review item 45). */
function checkReminderCall(
  caller: { permissions: readonly VoicePermission[] },
  actAs: boolean,
  reminderCall: boolean | undefined,
): void {
  if (reminderCall !== true) return;
  const extra = APPOINTMENT_FIELD_EXTRA_PERMISSIONS.reminder_call;
  if (!extraPermissionAllowed(caller.permissions, extra, { actAs })) {
    throw new DomainError(
      'not_allowed',
      actAs
        ? 'Reminder calls are turned on by the organization itself, never while acting as it.'
        : `Turning on reminder calls also needs ${extra}.`,
    );
  }
}

routes.openapi(calls.listAppointments, async (c) => {
  const query = c.req.valid('query');
  let after: { startsAt: Date; id: string } | undefined;
  if (query.cursor !== undefined) {
    const position = decodeCursor(query.cursor);
    if (typeof position.s !== 'string' || typeof position.id !== 'string' || Number.isNaN(Date.parse(position.s))) {
      throw new DomainError('invalid_input', 'The cursor is not one this list wrote.');
    }
    after = { startsAt: new Date(position.s), id: position.id };
  }
  const { db } = services(c);
  const page = await withOrg(db, c.get('orgId'), (tx) =>
    scoped(tx, () =>
      listAppointments(tx, {
        limit: query.limit,
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.from === undefined ? {} : { from: new Date(query.from) }),
        ...(query.to === undefined ? {} : { to: new Date(query.to) }),
        ...(after === undefined ? {} : { after }),
      }),
    ),
  );
  return c.json(
    {
      items: page.items,
      next_cursor: page.next === null ? null : encodeCursor({ s: page.next.startsAt.toISOString(), id: page.next.id }),
    },
    200,
  );
});

routes.openapi(calls.createAppointment, async (c) => {
  const body = c.req.valid('json');
  checkReminderCall(c.get('caller'), c.get('actAs'), body.reminder_call);
  const s = services(c);
  const created = await withOrg(s.db, c.get('orgId'), (tx) =>
    scoped(tx, () =>
      createAppointment(tx, depsFromServices(s), {
        contactId: body.contact_id,
        serviceId: body.service_id,
        staffId: body.staff_id ?? null,
        name: body.name,
        startsAt: new Date(body.starts_at),
        status: body.status ?? 'booked',
        reminderCall: body.reminder_call ?? false,
      }),
    ),
  );
  return c.json(created, 201);
});

routes.openapi(calls.getAppointment, async (c) => {
  const { id } = c.req.valid('param');
  const detail = await withOrg(services(c).db, c.get('orgId'), (tx) => scoped(tx, () => appointmentDetail(tx, id)));
  return c.json(detail, 200);
});

routes.openapi(calls.patchAppointment, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  checkReminderCall(c.get('caller'), c.get('actAs'), body.reminder_call);
  const s = services(c);
  const changed = await withOrg(s.db, c.get('orgId'), (tx) =>
    scoped(tx, async () => {
      const current = await requireAppointment(tx, id, true);
      assertIfMatch(c, etagOf(await appointmentDetail(tx, id)));
      return patchAppointment(tx, depsFromServices(s), current, {
        ...(body.staff_id === undefined ? {} : { staffId: body.staff_id }),
        ...(body.name === undefined ? {} : { name: body.name }),
        ...(body.starts_at === undefined ? {} : { startsAt: new Date(body.starts_at) }),
        ...(body.status === undefined ? {} : { status: body.status }),
        ...(body.reminder_call === undefined ? {} : { reminderCall: body.reminder_call }),
      });
    }),
  );
  return c.json(changed, 200);
});

routes.openapi(calls.deleteAppointment, async (c) => {
  const { id } = c.req.valid('param');
  const s = services(c);
  await withOrg(s.db, c.get('orgId'), (tx) =>
    scoped(tx, async () => {
      const current = await requireAppointment(tx, id, true);
      assertIfMatch(c, etagOf(await appointmentDetail(tx, id)));
      await deleteAppointment(tx, depsFromServices(s), current);
    }),
  );
  return c.body(null, 204);
});

// Staff and availability rules (briefs QUESTIONS.md Q17) ------------------------------------------------

/** A page cursor of the staff or rules lists, or a 422 on the query. */
function createdAfter(cursor: string | undefined): CreatedPosition | undefined {
  if (cursor === undefined) return undefined;
  const position = decodeCursor(cursor);
  if (!isCreatedPosition(position.at, position.id)) {
    throw new ApiProblem('invalid_input', {
      detail: 'The cursor is not one this list gave.',
      errors: [fieldError('query', ['cursor'], 'not a cursor of this list')],
    });
  }
  return { createdAt: String(position.at), id: String(position.id) };
}

function nextCursor(next: CreatedPosition | null): string | null {
  return next === null ? null : encodeCursor({ at: next.createdAt, id: next.id });
}

routes.openapi(org.staff.list, async (c) => {
  const query = c.req.valid('query');
  const after = createdAfter(query.cursor);
  const page = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    scoped(tx, () => listStaffPage(tx, { limit: query.limit, ...(after === undefined ? {} : { after }) })),
  );
  return c.json({ items: page.items, next_cursor: nextCursor(page.next) }, 200);
});

// The catalog declares these bodies through one generic helper, so they are read as declared.
routes.openapi(org.staff.create, async (c) => {
  const { name } = org.StaffCreateSchema.parse(c.req.valid('json'));
  const s = services(c);
  const created = await withOrg(s.db, c.get('orgId'), (tx) =>
    scoped(tx, async () => {
      const member = await addStaff(tx, { name }, s.now());
      return requireStaff(tx, member.id);
    }),
  );
  return c.json(created, 201);
});

routes.openapi(org.staff.get, async (c) => {
  const { id } = c.req.valid('param');
  const member = await withOrg(services(c).db, c.get('orgId'), (tx) => scoped(tx, () => requireStaff(tx, id)));
  return c.json(member, 200);
});

routes.openapi(org.staff.patch, async (c) => {
  const { id } = c.req.valid('param');
  const body = org.StaffCreateSchema.partial().parse(c.req.valid('json'));
  const changed = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    scoped(tx, async () => {
      assertIfMatch(c, etagOf(await requireStaff(tx, id, true)));
      if (body.name !== undefined) await renameStaff(tx, id as StaffId, body.name);
      return requireStaff(tx, id);
    }),
  );
  return c.json(changed, 200);
});

// Their rules go with them; their appointments stay, with nobody named (availability.ts removeStaff).
routes.openapi(org.staff.delete, async (c) => {
  const { id } = c.req.valid('param');
  await withOrg(services(c).db, c.get('orgId'), (tx) =>
    scoped(tx, async () => {
      assertIfMatch(c, etagOf(await requireStaff(tx, id, true)));
      await removeStaff(tx, id as StaffId);
    }),
  );
  return c.body(null, 204);
});

routes.openapi(org.availabilityRules.list, async (c) => {
  const query = c.req.valid('query');
  const after = createdAfter(query.cursor);
  const page = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    scoped(tx, () => listRulePage(tx, { limit: query.limit, ...(after === undefined ? {} : { after }) })),
  );
  return c.json({ items: page.items, next_cursor: nextCursor(page.next) }, 200);
});

routes.openapi(org.availabilityRules.create, async (c) => {
  const body = org.AvailabilityRuleCreateSchema.parse(c.req.valid('json'));
  const s = services(c);
  const created = await withOrg(s.db, c.get('orgId'), (tx) =>
    scoped(tx, () => createRule(tx, depsFromServices(s), body, s.now())),
  );
  return c.json(created, 201);
});

routes.openapi(org.availabilityRules.get, async (c) => {
  const { id } = c.req.valid('param');
  const rule = await withOrg(services(c).db, c.get('orgId'), (tx) => scoped(tx, () => requireRule(tx, id)));
  return c.json(rule, 200);
});

routes.openapi(org.availabilityRules.patch, async (c) => {
  const { id } = c.req.valid('param');
  const body = org.AvailabilityRuleCreateSchema.partial().parse(c.req.valid('json'));
  const s = services(c);
  const changed = await withOrg(s.db, c.get('orgId'), (tx) =>
    scoped(tx, async () => {
      const current = await requireRule(tx, id, true);
      assertIfMatch(c, etagOf(current));
      return patchRule(tx, depsFromServices(s), current, body);
    }),
  );
  return c.json(changed, 200);
});

routes.openapi(org.availabilityRules.delete, async (c) => {
  const { id } = c.req.valid('param');
  await withOrg(services(c).db, c.get('orgId'), (tx) =>
    scoped(tx, async () => {
      assertIfMatch(c, etagOf(await requireRule(tx, id, true)));
      await removeAvailabilityRule(tx, id);
    }),
  );
  return c.body(null, 204);
});

registerServiceRoutes(routes);
