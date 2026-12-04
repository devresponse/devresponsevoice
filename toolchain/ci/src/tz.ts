// The time zone data both runtimes use (README "Time zone data"). Bun 1.4.4's built-in data is older
// than IANA tz 2026e, which keeps British Columbia, Alberta, Manitoba and the Northwest Territories on
// daylight time from 2026-11-01; Node 24 has 2026e. Calling windows depend on it (design L-3, 11.2
// step 5), so CI, the image and local runs point ICU at the same files in ../tz through
// ICU_TIMEZONE_FILES_DIR, which ICU reads when the process starts.

/** The IANA tz release in toolchain/ci/tz. */
export const TZ_VERSION = '2026e';

/** A zone and an instant on which the pinned data and Bun 1.4.4's built-in data disagree. */
export const TZ_CANARY = { zone: 'America/Vancouver', at: '2026-11-15T12:00:00Z', offset: 'GMT-07:00' } as const;

/** The JavaScript that prints the canary zone's UTC offset at the canary instant (also run in the image). */
export const CANARY_SCRIPT = `console.log(new Intl.DateTimeFormat('en-CA', { timeZone: '${TZ_CANARY.zone}', timeZoneName: 'longOffset' }).formatToParts(new Date('${TZ_CANARY.at}')).find((part) => part.type === 'timeZoneName').value)`;

/** The canary zone's UTC offset at the canary instant on this runtime, such as `GMT-07:00`. */
export function canaryOffset(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ_CANARY.zone,
    timeZoneName: 'longOffset',
  }).formatToParts(new Date(TZ_CANARY.at));
  return parts.find((part) => part.type === 'timeZoneName')?.value ?? '';
}

/**
 * Null when this runtime uses the pinned time zone data; otherwise what differs and how to fix it.
 * Node reports the release it loaded (`process.versions.tz`); Bun doesn't, so on Bun the canary decides.
 */
export function tzProblem(): string | null {
  const fix = `set ICU_TIMEZONE_FILES_DIR to the full path of toolchain/ci/tz before starting the runtime (toolchain/ci/README.md "Time zone data")`;
  const loaded = typeof process.versions.bun === 'string' ? undefined : process.versions.tz;
  if (loaded !== undefined && loaded !== TZ_VERSION) {
    return `Node loaded time zone data ${loaded}, not the pinned ${TZ_VERSION}: ${fix}`;
  }
  const offset = canaryOffset();
  if (offset !== TZ_CANARY.offset) {
    return `${TZ_CANARY.zone} at ${TZ_CANARY.at} is ${offset} here, ${TZ_CANARY.offset} in tz ${TZ_VERSION}: ${fix}`;
  }
  return null;
}
