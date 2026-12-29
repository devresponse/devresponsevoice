// `ops.vendor_bindings` rows (7.2) as the contracts' Binding, and the one way this package changes them:
// `switchBinding`, which moves new work to another adapter of the binding and emits its events in the
// same platform transaction, as the ops module: the public `vendor.failover` or `vendor.switched_back`
// through the EventSink (7.3), and the internal `ops.vendor.switched.v1` with its direction.

import {
  type AdapterLevel,
  type Binding,
  BindingSchema,
  type Dependency,
  type EventSink,
} from '@devresponse/voice-contracts';
import { emit, type PlatformTransaction } from '@devresponse/voice-db';
import { scoped } from './tables.ts';

/** The internal event of every switch (ops.outbox). `direction`: `failover` or `switch_back`. */
export const VENDOR_SWITCHED_EVENT = 'ops.vendor.switched.v1';

/** Reads a dependency's binding row, locked for update when asked; null when it has no row yet. */
export async function readBinding(
  tx: PlatformTransaction,
  dependency: Dependency,
  options: { lock?: boolean } = {},
): Promise<Binding | null> {
  const row = await scoped(tx, (db) => {
    let query = db.selectFrom('ops.vendor_bindings').selectAll().where('dependency', '=', dependency);
    if (options.lock === true) query = query.forUpdate();
    return query.executeTakeFirst();
  });
  return row === undefined ? null : bindingOfRow(row as BindingRow);
}

/** Every binding row, by dependency. A row BindingSchema refuses is left out. */
export async function readBindings(tx: PlatformTransaction): Promise<Binding[]> {
  const rows = await scoped(tx, (db) =>
    db.selectFrom('ops.vendor_bindings').selectAll().orderBy('dependency').execute(),
  );
  const out: Binding[] = [];
  for (const row of rows) {
    const binding = safeBindingOfRow(row as BindingRow);
    if (binding !== null) out.push(binding);
  }
  return out;
}

interface BindingRow {
  dependency: string;
  adapter_order: string[];
  levels: Record<string, AdapterLevel>;
  mode: 'auto' | 'manual';
  active: string;
  switched_at: Date | null;
  switched_by: string | null;
  reason: string | null;
}

function rowShape(row: BindingRow): unknown {
  return {
    dependency: row.dependency,
    order: row.adapter_order,
    levels: row.levels,
    mode: row.mode,
    active: row.active,
    switchedAt: row.switched_at,
    switchedBy: row.switched_by,
    reason: row.reason,
  };
}

function bindingOfRow(row: BindingRow): Binding {
  return BindingSchema.parse(rowShape(row));
}

function safeBindingOfRow(row: BindingRow): Binding | null {
  const parsed = BindingSchema.safeParse(rowShape(row));
  return parsed.success ? parsed.data : null;
}

/** How a switch is recorded (7.2 audit columns) and which event reports it. */
export interface SwitchAudit {
  /** A kit user ID, or `auto` for an automatic switch. */
  by: string;
  reason: string;
  at: Date;
  /** `vendor.failover` for a move to a fallback, `vendor.switched_back` for a move back to the primary (7.3). */
  event: 'vendor.failover' | 'vendor.switched_back';
}

/**
 * Moves the binding's new work to `to`, which must be in its order: it becomes the active and only
 * `live` adapter, and the one it replaces becomes `ready` (7.2, 7.4; contracts Q71). Writes the audit
 * columns and emits the event in `tx`, so both commit or roll back with the switch. Returns the binding
 * written. The caller holds the row's lock (`readBinding(…, { lock: true })`).
 */
export async function switchBinding(
  tx: PlatformTransaction,
  events: EventSink<PlatformTransaction>,
  current: Binding,
  to: string,
  audit: SwitchAudit,
): Promise<Binding> {
  if (!current.order.includes(to)) throw new Error(`${to} is not in the ${current.dependency} binding's order`);
  if (current.active === to) throw new Error(`${to} is already the active ${current.dependency} adapter`);
  const levels: Record<string, AdapterLevel> = { ...current.levels, [current.active]: 'ready', [to]: 'live' };
  const next = BindingSchema.parse({
    ...current,
    levels,
    active: to,
    switchedAt: audit.at,
    switchedBy: audit.by,
    reason: audit.reason,
  });
  await scoped(tx, async (db) => {
    const { version } = await db
      .updateTable('ops.vendor_bindings')
      .set({
        levels: JSON.stringify(next.levels),
        active: next.active,
        switched_at: audit.at,
        switched_by: audit.by,
        reason: audit.reason,
      })
      .where('dependency', '=', current.dependency)
      .returning('version')
      .executeTakeFirstOrThrow();
    await events.emit(tx, {
      type: audit.event,
      data: { dependency: current.dependency, from_adapter: current.active, to_adapter: to, switched_by: audit.by },
    });
    await emit(tx, {
      type: VENDOR_SWITCHED_EVENT,
      aggregateType: 'vendor_binding',
      aggregateId: current.dependency,
      // The row's version after this switch, taken under its lock: the app's clock could go backwards
      // between two instances (review item 29).
      aggregateVersion: version,
      occurredAt: audit.at,
      payload: {
        dependency: current.dependency,
        direction: audit.event === 'vendor.switched_back' ? 'switch_back' : 'failover',
        from_adapter: current.active,
        to_adapter: to,
        switched_by: audit.by,
        reason: audit.reason,
      },
    });
  });
  return next;
}

/** Sets one adapter's level, leaving the active one alone (`drv ops prepare`, 7.3, 7.4). */
export async function setLevel(
  tx: PlatformTransaction,
  current: Binding,
  adapter: string,
  level: Exclude<AdapterLevel, 'live'>,
): Promise<Binding> {
  if (adapter === current.active) throw new Error(`${adapter} is the active adapter; its level stays live`);
  const next = BindingSchema.parse({ ...current, levels: { ...current.levels, [adapter]: level } });
  await scoped(tx, (db) =>
    db
      .updateTable('ops.vendor_bindings')
      .set({ levels: JSON.stringify(next.levels) })
      .where('dependency', '=', current.dependency)
      .execute(),
  );
  return next;
}
