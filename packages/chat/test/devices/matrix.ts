// The devices and window sizes the website widget is checked on. Sizes come from Playwright's own
// descriptors where it has the device: they are what a page gets with the browser's bars on screen.

import { devices } from 'playwright';

export type Engine = 'chromium' | 'webkit' | 'firefox';

export interface Device {
  name: string;
  /** The engines its people browse with: on an iPhone or iPad every browser is WebKit. */
  engines: readonly Engine[];
  /** How Playwright opens it: size, pixel ratio, touch, and whether it lays out as a phone does. */
  context: {
    viewport: { width: number; height: number };
    userAgent?: string;
    deviceScaleFactor?: number;
    isMobile?: boolean;
    hasTouch?: boolean;
  };
}

/** Both ways up, as `name` and `name landscape`. */
function touch(engine: Engine, names: readonly string[]): Device[] {
  return names.flatMap((device) =>
    [device, `${device} landscape`].map((name) => {
      const known = devices[name];
      if (known === undefined) throw new Error(`Playwright has no device "${name}"`);
      const { defaultBrowserType: _, ...context } = known;
      return { name, engines: [engine], context };
    }),
  );
}

/** A size Playwright has no device for. */
function sized(engine: Engine, name: string, width: number, height: number, like: string): Device {
  const { defaultBrowserType: _, ...context } = devices[like] ?? {};
  return { name, engines: [engine], context: { ...context, viewport: { width, height } } };
}

const window = (name: string, width: number, height: number, deviceScaleFactor = 1): Device => ({
  name,
  engines: ['chromium', 'webkit', 'firefox'],
  context: { viewport: { width, height }, deviceScaleFactor },
});

export const DEVICES: readonly Device[] = [
  ...touch('webkit', [
    'iPhone SE',
    'iPhone SE (3rd gen)',
    'iPhone 13 Mini',
    'iPhone 15',
    'iPhone 16e',
    'iPhone 17',
    'iPhone Air',
    'iPhone 17 Pro Max',
  ]),
  ...touch('webkit', ['iPad Mini', 'iPad (gen 7)', 'iPad (gen 11)', 'iPad Pro 11']),
  sized('webkit', 'iPad Pro 13', 1032, 1376, 'iPad Pro 11'),
  sized('webkit', 'iPad Pro 13 landscape', 1376, 1032, 'iPad Pro 11 landscape'),
  sized('webkit', 'iPad beside another app, a third', 320, 1000, 'iPad Pro 11'),
  sized('webkit', 'iPad beside another app, a half', 507, 1000, 'iPad Pro 11'),
  sized('webkit', 'iPad beside another app, two thirds', 678, 1000, 'iPad Pro 11'),
  ...touch('chromium', [
    'Galaxy S9+',
    'Galaxy S24',
    'Galaxy A55',
    'Pixel 7',
    'Pixel 9',
    'Pixel 9 Pro XL',
    'Galaxy Z Flip 6 Cover',
    'Galaxy Z Flip 7 Cover',
    'Galaxy Z Fold 7 Cover',
    'Galaxy Z Fold 7',
    'Galaxy Tab S4',
    'Galaxy Tab S9',
  ]),
  window('small window', 800, 600),
  window('low window', 1280, 400),
  window('narrow window', 481, 700),
  window('laptop 1280 x 720', 1280, 720),
  window('laptop 1366 x 768', 1366, 768),
  window('laptop 1440 x 900, Retina', 1440, 900, 2),
  window('desktop 1920 x 1080', 1920, 1080),
  window('desktop 2560 x 1440', 2560, 1440),
  window('desktop 3840 x 2160', 3840, 2160),
  window('ultrawide 3440 x 1440', 3440, 1440),
  // What a 1280 x 1024 screen gives a page at 200% and at 400% zoom (WCAG 2.2, 1.4.4 and 1.4.10).
  window('zoomed to 200%', 640, 512, 2),
  window('zoomed to 400%', 320, 256, 4),
];
