// The check at start that this process reads the pinned time zone data. Calling hours depend on
// the callee's local time (design L-3, 11.2 step 5). Bun 1.4.4's built-in data is older than IANA
// tz 2026e and puts British Columbia, Alberta, Manitoba and the Northwest Territories an hour
// behind from 2026-11-01, so a server on that data would let a call out up to an hour after the
// calling window closes. ICU reads the pinned files once, when the process starts, from the folder
// named by ICU_TIMEZONE_FILES_DIR, and only the image and CI set that variable. So the server
// refuses to start on any other data, whoever starts it.
//
// The release and the canary are the ones toolchain/ci/src/tz.ts pins for CI and the image. Product
// code may not import the toolchain, so they are written again here, and toolchain/ci/test/tz.test.ts
// fails when the two files disagree.

/** The IANA tz release the server must run on: the one in toolchain/ci/tz. */
export const TZ_VERSION = '2026e';

/** A zone and an instant on which the pinned data and Bun 1.4.4's built-in data disagree. */
export const TZ_CANARY = { zone: 'America/Vancouver', at: '2026-11-15T12:00:00Z', offset: 'GMT-07:00' } as const;

/** What a runtime reports about its time zone data. */
export interface TzReading {
  /** The release the runtime says it loaded. Node reports it (`process.versions.tz`); Bun doesn't. */
  loaded: string | undefined;
  /** The canary zone's UTC offset at the canary instant, such as `GMT-07:00`. */
  canaryOffset: string;
}

export function readTz(): TzReading {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ_CANARY.zone,
    timeZoneName: 'longOffset',
  }).formatToParts(new Date(TZ_CANARY.at));
  return {
    loaded: typeof process.versions.bun === 'string' ? undefined : process.versions.tz,
    canaryOffset: parts.find((part) => part.type === 'timeZoneName')?.value ?? '',
  };
}

/** Null when the reading is the pinned release; otherwise what differs and how to fix it. */
export function tzProblem(reading: TzReading): string | null {
  const fix =
    'set ICU_TIMEZONE_FILES_DIR to the full path of the pinned time zone files before starting the runtime (toolchain/ci/tz in the repository, /opt/icu-tz in the image)';
  if (reading.loaded !== undefined && reading.loaded !== TZ_VERSION) {
    return `this runtime loaded time zone data ${reading.loaded}, not the pinned ${TZ_VERSION}: ${fix}`;
  }
  if (reading.canaryOffset !== TZ_CANARY.offset) {
    return `${TZ_CANARY.zone} at ${TZ_CANARY.at} is ${reading.canaryOffset} here and ${TZ_CANARY.offset} in tz ${TZ_VERSION}: ${fix}`;
  }
  return null;
}

/** Throws unless this process reads the pinned time zone data. main.ts calls it before it listens. */
export function assertPinnedTz(reading: TzReading = readTz()): void {
  const problem = tzProblem(reading);
  if (problem !== null) throw new Error(`Wrong time zone data, so local times would be wrong: ${problem}`);
}
