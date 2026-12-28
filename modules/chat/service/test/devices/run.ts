// Opens the website widget as a visitor does on every device of matrix.ts, and fails when something is
// cut off, covered, too small to touch, or makes the page scroll sideways. It leaves screenshots.
//
//   bun run devices                             every engine installed (README, "Devices")
//   bun run devices --engine webkit --only iPad --shots /tmp/shots

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { type Browser, type BrowserType, chromium, type Frame, firefox, type Page, webkit } from 'playwright';
import { DEVICES, type Device, type Engine } from './matrix.ts';
import { serve } from './serve.ts';

const { values } = parseArgs({
  options: {
    engine: { type: 'string' },
    only: { type: 'string' },
    shots: { type: 'string' },
    any: { type: 'boolean' },
  },
});
const ENGINES: Record<Engine, BrowserType> = { chromium, webkit, firefox };
/** WCAG 2.2, 2.5.8 asks for 24; these are the sizes this widget promises. */
const MIN_TARGET = 32;
const MIN_LAUNCHER = 44;

/** Runs in the panel: everything a visitor can press or type in, and what sticks out sideways. */
const PANEL_FACTS = `(() => {
  const width = innerWidth;
  const label = (el) => (el.getAttribute('aria-label') || el.innerText || el.name || el.className || el.tagName).trim().slice(0, 40);
  const targets = [...document.querySelectorAll('button, input, textarea, a')].map((el) => {
    const box = (el.closest('.kinds label') || el).getBoundingClientRect();
    return { label: label(el), link: el.tagName === 'A', left: box.left, right: box.right, width: box.width, height: box.height,
      font: parseFloat(getComputedStyle(el).fontSize), typed: el.matches('textarea, input:not([type=radio])') };
  });
  const scrolls = [document.documentElement, ...document.querySelectorAll('.log, form')]
    .filter((el) => el.scrollWidth > el.clientWidth + 1).map(label);
  const seen = (selector) => { const el = document.querySelector(selector); if (!el) return null;
    const { top, bottom, height } = el.getBoundingClientRect(); return { top, bottom, height }; };
  return { width, height: innerHeight, targets, scrolls, header: seen('header'), input: seen('form.ask textarea'), log: seen('.log') };
})()`;
interface Seen {
  top: number;
  bottom: number;
  height: number;
}
interface PanelFacts {
  width: number;
  height: number;
  targets: Array<{
    label: string;
    link: boolean;
    left: number;
    right: number;
    width: number;
    height: number;
    font: number;
    typed: boolean;
  }>;
  scrolls: string[];
  header: Seen | null;
  input: Seen | null;
  log: Seen | null;
}

/** An on-screen keyboard: it covers the page's lower part, and tells only the visual viewport. */
const FAKE_KEYBOARD = `(() => {
  const real = window.visualViewport; const fake = new EventTarget(); let covered = 0;
  for (const name of ['width', 'height', 'offsetLeft', 'offsetTop', 'pageLeft', 'pageTop', 'scale'])
    Object.defineProperty(fake, name, { get: () => real[name] - (name === 'height' ? covered : 0) });
  Object.defineProperty(window, 'visualViewport', { value: fake, configurable: true });
  window.keyboard = (height) => { covered = height; fake.dispatchEvent(new Event('resize')); };
})()`;

async function check(
  page: Page,
  site: string,
  device: Device,
  shot: (name: string) => Promise<void>,
): Promise<string[]> {
  const wrong: string[] = [];
  const must = (fine: boolean, what: string): void => {
    if (!fine) wrong.push(what);
  };
  const { width, height } = device.context.viewport;
  const touch = device.context.hasTouch === true;
  const launcher = page.locator('[data-voice-chat] button');
  const iframe = page.locator('[data-voice-chat] iframe');
  const sideways = () => page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');
  const panel = (): Frame => {
    const found = page.frames().find((one) => one.url().includes('/chat/v1/frame/'));
    if (found === undefined) throw new Error('the panel has no frame');
    return found;
  };
  const inPage = async (what: string, box: { x: number; y: number; width: number; height: number } | null) => {
    must(
      box !== null &&
        box.x >= -0.5 &&
        box.y >= -0.5 &&
        box.x + box.width <= width + 0.5 &&
        box.y + box.height <= height + 0.5,
      `${what} is outside the screen: ${JSON.stringify(box)}`,
    );
  };
  const inPanel = async (when: string): Promise<PanelFacts> => {
    const facts = (await panel().evaluate(PANEL_FACTS)) as PanelFacts;
    must(facts.scrolls.length === 0, `${when}: scrolls sideways: ${facts.scrolls.join(', ')}`);
    for (const one of facts.targets) {
      must(one.left >= -0.5 && one.right <= facts.width + 0.5, `${when}: "${one.label}" is cut off sideways`);
      must(
        one.link || (one.height >= MIN_TARGET && one.width >= MIN_TARGET),
        `${when}: "${one.label}" is ${Math.round(one.width)} x ${Math.round(one.height)}`,
      );
      must(!one.typed || one.font >= 16, `${when}: "${one.label}" has ${one.font}px text, so an iPhone zooms in`);
    }
    if (facts.input !== null && facts.header !== null) {
      must(facts.header.height <= 72, `${when}: the header is ${Math.round(facts.header.height)}px high`);
      must(facts.header.top >= -0.5, `${when}: the header is above the panel`);
      must(facts.input.bottom <= facts.height + 0.5, `${when}: the input is below the panel`);
      must(
        (facts.log?.height ?? 0) >= 60,
        `${when}: ${Math.round(facts.log?.height ?? 0)}px are left for the conversation`,
      );
    }
    return facts;
  };

  // The button.
  await page.goto(site);
  await launcher.waitFor();
  const button = await launcher.boundingBox();
  await inPage('the button', button);
  must((button?.height ?? 0) >= MIN_LAUNCHER, `the button is ${button?.height}px high`);
  must((await sideways()) === 0, 'the page scrolls sideways');
  await shot('1-button');

  // The panel.
  await page.evaluate('scrollTo(0, 300)');
  const press = (what: ReturnType<Frame['locator']>) => (touch ? what.tap() : what.click());
  await press(launcher);
  // The frame is there at once, and its page a moment later.
  await page.frameLocator('[data-voice-chat] iframe').locator('form.ask textarea').waitFor();
  await panel().locator('.suggestions').waitFor();
  const box = await iframe.boundingBox();
  await inPage('the panel', box);
  const phone = width <= 480 || height <= 480;
  if (phone)
    must(box?.width === width && box.height === height, `the panel leaves part of a phone: ${JSON.stringify(box)}`);
  else must((box?.width ?? 0) >= 320 && (box?.height ?? 0) >= 380, `the panel is ${box?.width} x ${box?.height}`);
  must((await sideways()) === 0, 'the page scrolls sideways under the panel');
  await inPanel('open');
  must((await panel().evaluate(`document.querySelector('.log').scrollTop`)) === 0, 'the greeting is scrolled away');
  // Long enough for a keyboard nobody asked for to come up, too.
  await page.waitForTimeout(300);
  const draft = panel().locator('form.ask textarea');
  if (touch) {
    const typing = await draft.evaluate('(input) => document.activeElement === input');
    must(!typing, 'opening it brings up the keyboard');
  } else {
    await page.keyboard.type('Hello');
    const typed = await draft.inputValue();
    must(typed === 'Hello', `typing "Hello" once it is open gives "${typed}"`);
    await draft.fill('');
  }
  await shot('2-open');

  // Answers: a list and a long address, a long text, and one endless word.
  let asked = 0;
  const answer = async () => {
    await panel().locator('.rate').nth(asked).waitFor();
    asked += 1;
  };
  const ask = async (question: string) => {
    await panel().locator('form.ask textarea').fill(question);
    await press(panel().locator('button.send'));
    await answer();
  };
  await press(panel().locator('button.chip').first());
  await answer();
  await inPanel('a list and a link');
  await shot('3-answer');
  await ask('How much is whitening?');
  await ask('What is the longest word?');
  await inPanel('an endless word');
  const end = await panel().evaluate(
    `(() => { const log = document.querySelector('.log'); return log.scrollHeight - log.scrollTop - log.clientHeight; })()`,
  );
  must(Number(end) < 4, `the last answer is ${end}px out of view`);

  // A question of several lines stays readable while it is typed.
  const input = panel().locator('form.ask textarea');
  const one = (await input.boundingBox())?.height ?? 0;
  await input.fill('One\nTwo\nThree');
  must(((await input.boundingBox())?.height ?? 0) > one + 20, 'the input shows one line of three');
  await inPanel('three lines typed');
  await input.fill('');

  // The keyboard of a phone or tablet.
  if (touch) {
    const covered = Math.round(height * (height > width ? 0.42 : 0.55));
    await input.focus();
    await page.evaluate(`keyboard(${covered})`);
    await page.waitForTimeout(80);
    const above = await iframe.boundingBox();
    must(
      above !== null && above.y >= -0.5 && above.y + above.height <= height - covered + 0.5,
      `the keyboard covers the panel: ${JSON.stringify(above)} above ${height - covered}`,
    );
    const facts = (await panel().evaluate(PANEL_FACTS)) as PanelFacts;
    must((facts.input?.bottom ?? Infinity) <= facts.height + 0.5, 'the keyboard covers the input');
    await shot('4-keyboard');
    await page.evaluate('keyboard(0)');
    await page.waitForTimeout(80);
    must(
      JSON.stringify(await iframe.boundingBox()) === JSON.stringify(box),
      'the panel stays small without the keyboard',
    );
  }

  // The form for the team, to its last button.
  await press(panel().locator('.more button'));
  await panel().locator('input[name=kind]').nth(1).check();
  await inPanel('the form');
  await shot('5-form');
  await panel().locator('input[name=name]').fill('Ana Roy');
  await panel().locator('input[name=phone]').fill('(416) 555-0100');
  await panel().locator('input[name=preferred_time]').fill('Friday morning');
  await press(panel().locator('form.request button.send'));
  await panel().locator('.log').waitFor();
  await inPanel('the request sent');
  await shot('6-sent');

  // Turned, or resized, with the panel open.
  if (touch) {
    await page.setViewportSize({ width: height, height: width });
    await page.waitForTimeout(80);
    const turned = await iframe.boundingBox();
    must(
      turned !== null &&
        turned.x >= 0 &&
        turned.y >= 0 &&
        turned.x + turned.width <= height &&
        turned.y + turned.height <= width,
      `turned, the panel is outside the screen: ${JSON.stringify(turned)}`,
    );
    await inPanel('turned');
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(80);
  }

  // Closed, the page is as it was.
  await press(panel().locator('header button[aria-label]').last());
  await iframe.waitFor({ state: 'hidden' });
  must(await launcher.isVisible(), 'the button is gone');
  must(
    Math.abs(Number(await page.evaluate('scrollY')) - 300) < 4,
    `the page moved to ${await page.evaluate('scrollY')}`,
  );
  await page.evaluate('scrollTo(0, 400)');
  must(Number(await page.evaluate('scrollY')) === 400, 'the page no longer scrolls');

  // French, with a title as long as one may be, and on the left.
  await page.goto(`${site}/fr`);
  await launcher.waitFor();
  await inPage('the button in French', await launcher.boundingBox());
  await shot('7-french');
  await press(launcher);
  await page.frameLocator('[data-voice-chat] iframe').locator('form.ask textarea').waitFor();
  await inPanel('French');
  await shot('8-french-open');
  await page.goto(`${site}/left`);
  await launcher.waitFor();
  const left = await launcher.boundingBox();
  await inPage('the button on the left', left);
  must((left?.x ?? width) < width / 4, 'the button is not on the left');
  return wrong;
}

const site = await serve();
let failed = 0;
let checked = 0;
try {
  for (const engine of ['chromium', 'webkit', 'firefox'] as const) {
    if (values.engine !== undefined && values.engine !== engine) continue;
    const chosen = DEVICES.filter(
      (one) => (values.any === true || one.engines.includes(engine)) && one.name.includes(values.only ?? ''),
    );
    if (chosen.length === 0) continue;
    const browser: Browser = await ENGINES[engine].launch();
    for (const device of chosen) {
      // Firefox has no phone layout in Playwright.
      const { isMobile, ...context } = device.context;
      const visitor = await browser.newContext({
        ...context,
        ...(engine === 'firefox' ? {} : { isMobile: isMobile ?? false }),
      });
      const page = await visitor.newPage();
      page.setDefaultTimeout(10_000);
      const wrong: string[] = [];
      let shooting = false;
      page.on('pageerror', (error) => wrong.push(`the page threw ${error.message}`));
      page.on('console', (message) => {
        // Android's setting for the chat's own page, which WebKit says it passes over.
        if (message.text().includes('"interactive-widget" not recognized')) return;
        // For a screenshot in WebKit, Playwright adds an empty style to the page, and the page's policy refuses it.
        if (shooting && engine === 'webkit' && message.text().startsWith('Refused to apply a stylesheet')) return;
        if (message.type() === 'error') wrong.push(`the console says ${message.text()}`);
      });
      if (context.hasTouch) await page.addInitScript(FAKE_KEYBOARD);
      const shot = async (name: string): Promise<void> => {
        if (values.shots === undefined) return;
        const folder = join(values.shots, engine, device.name.replaceAll(/[^\w]+/g, '-'));
        mkdirSync(folder, { recursive: true });
        shooting = true;
        await page.screenshot({ path: join(folder, `${name}.png`), scale: 'css' });
        await page.waitForTimeout(50);
        shooting = false;
      };
      try {
        wrong.push(...(await check(page, site.url, device, shot)));
      } catch (error) {
        wrong.push(`stopped: ${error instanceof Error ? error.message : error}`);
        await shot('stopped').catch(() => {});
      }
      await visitor.close();
      checked += 1;
      if (wrong.length > 0) failed += 1;
      const { width, height } = device.context.viewport;
      console.log(`${wrong.length === 0 ? 'ok  ' : 'FAIL'} ${engine} ${device.name} (${width} x ${height})`);
      for (const one of new Set(wrong)) console.log(`       ${one}`);
    }
    await browser.close();
  }
} finally {
  await site.close();
}
console.log(`${checked - failed} of ${checked} devices are fine`);
process.exit(failed === 0 && checked > 0 ? 0 : 1);
