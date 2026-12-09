// @devresponse/voice-failover (W1-FAIL, design 7.2, 7.3, 7.4, 13.1): `withFailover`, the breakers per
// adapter and account, the automatic switch with its capacity check, and /v1/ops/vendors.

export * from './alerts.ts';
export { readBinding, readBindings, type SwitchAudit, setLevel, switchBinding } from './bindings.ts';
export {
  type BreakerGate,
  type BreakerOpening,
  type BreakerStatus,
  breakerKeyOf,
  breakerStatuses,
  orgBreakerKey,
  platformBreakerKey,
} from './breakers.ts';
export * from './capacity.ts';
export {
  createFailover,
  createFailoverServices,
  VendorFailover,
  type VendorFailoverOptions,
  vendorOf,
} from './failover.ts';
export { routes, vendorOpsFrom } from './routes.ts';
export type { FailoverTables } from './tables.ts';
export * from './vendors.ts';
