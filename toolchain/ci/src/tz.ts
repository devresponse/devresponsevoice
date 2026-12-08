// The time zone data both runtimes use (README "Time zone data"). Bun 1.4.4's built-in data is older
// than IANA tz 2026e, which keeps British Columbia, Alberta, Manitoba and the Northwest Territories on
// daylight time from 2026-11-01; Node 24 has 2026e. Calling windows depend on it (design L-3, 11.2
// step 5), so CI, the image and local runs point ICU at the same files in ../tz through
// ICU_TIMEZONE_FILES_DIR, which ICU reads when the process starts.

/** The IANA tz release in toolchain/ci/tz. */
export const TZ_VERSION = '2026e';

/**
 * The files in toolchain/ci/tz and the SHA-256 of each, as published for the release in
 * `tzdata/icunew/<release>/44/le` of the unicode-org/icu-data repository. test/tz.test.ts checks
 * every file against it, so a wrong or half-updated folder fails whatever zone it changes.
 */
export const TZ_FILES: Readonly<Record<string, string>> = {
  'metaZones.res': '5b484c7f02c99d5164208ce84e18fba67c6314d77cf60503e2b19f708b66c6da',
  'timezoneTypes.res': '5e77ce5afb7374a36cbe3be197d0a6deaa919e6f672c2a372f7a9d91b7f8534f',
  'windowsZones.res': 'b8c3a7adb94fd659f8203ee4af4dc72a4e6b14566baac1855c493096f337184b',
  'zoneinfo64.res': '5a168fb78cccfc872f9a50e91facf0bf8b7204a6c4f92fe5c64a8165e9e62448',
};

/** The Unicode licence notice that must travel with the files, in the same folder and the image. */
export const TZ_LICENSE_FILE = 'LICENSE';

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

const RELEASE = /^(\d{4})([a-z]+)$/;

/**
 * The releases in `names` that are newer than `pinned`, oldest first. Names that are not IANA
 * releases (four digits and letters, such as 2026e) are ignored. tz-watch.ts uses it.
 */
export function newerReleases(pinned: string, names: readonly string[]): string[] {
  const key = (release: string): string => {
    const match = RELEASE.exec(release);
    // The letters sort by length first: after 2026z comes 2026za.
    return match ? `${match[1]}${String(match[2]?.length).padStart(2, '0')}${match[2]}` : '';
  };
  const floor = key(pinned);
  if (floor === '') throw new Error(`"${pinned}" is not an IANA tz release such as 2026e`);
  return names.filter((name) => key(name) > floor).sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}
