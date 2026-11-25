/**
 * Headless mobile-viewport check of the typed local pipeline on staging.
 * Bare host URL, Burleson geolocation, type the Cook Children's Maine phrase,
 * expect Confirm?, type yes, expect the route to run. Never restarts services.
 *
 * TTS /speak is stubbed with a tiny WAV so headless Chrome is not blocked
 * waiting for audio `ended`. Snap, Laya, routing, and execute stay live.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import puppeteer from 'puppeteer';

const OUT = resolve('/workspace/recon/gev-eval-checkpoints/chat-verify');
const STAGING = 'https://100.98.191.220:8443/';
const PHRASE = "Take me to Cook children's Fort Worth, Maine";
const BURLESON = { latitude: 32.54208, longitude: -97.32085, accuracy: 12 };
mkdirSync(OUT, { recursive: true });

function tinyWav() {
  const samples = 256;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  return buf;
}

const log = [];
const note = (msg, extra = {}) => {
  const row = { t: new Date().toISOString(), msg, ...extra };
  log.push(row);
  console.log(msg, Object.keys(extra).length ? JSON.stringify(extra) : '');
};

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  acceptInsecureCerts: true,
  args: [
    '--no-sandbox',
    '--disable-gpu',
    '--ignore-certificate-errors',
    '--allow-insecure-localhost',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
  ],
});

const context = browser.defaultBrowserContext();
await context.overridePermissions(STAGING, ['geolocation']);

const page = await browser.newPage();
page.setDefaultTimeout(120000);
await page.setViewport({
  width: 390,
  height: 844,
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 2,
});
await page.setUserAgent(
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
);
await page.setGeolocation(BURLESON);

await page.setRequestInterception(true);
page.on('request', (req) => {
  try {
    const path = new URL(req.url()).pathname;
    if (req.method() === 'POST' && path.endsWith('/speak')) {
      note('stub /speak', { path });
      void req.respond({
        status: 200,
        contentType: 'audio/wav',
        headers: { 'access-control-allow-origin': '*' },
        body: tinyWav(),
      });
      return;
    }
    void req.continue();
  } catch {
    try {
      void req.continue();
    } catch {
      /* already handled */
    }
  }
});

await page.evaluateOnNewDocument((pos) => {
  const Orig = window.Audio;
  window.Audio = function Audio(...args) {
    const el = new Orig(...args);
    const kick = () =>
      setTimeout(() => {
        try {
          el.dispatchEvent(new Event('ended'));
        } catch {
          /* ignore */
        }
      }, 80);
    const play = el.play.bind(el);
    el.play = (...a) => {
      const p = play(...a);
      kick();
      return p;
    };
    return el;
  };
  window.Audio.prototype = Orig.prototype;

  const fix = {
    coords: {
      latitude: pos.latitude,
      longitude: pos.longitude,
      accuracy: pos.accuracy,
      altitude: null,
      altitudeAccuracy: null,
      heading: null,
      speed: null,
    },
    timestamp: Date.now(),
  };
  const geo = {
    getCurrentPosition(ok) {
      ok({ ...fix, timestamp: Date.now() });
    },
    watchPosition(ok) {
      ok({ ...fix, timestamp: Date.now() });
      return 1;
    },
    clearWatch() {},
  };
  try {
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: geo,
    });
  } catch {
    navigator.geolocation.getCurrentPosition = geo.getCurrentPosition;
    navigator.geolocation.watchPosition = geo.watchPosition;
  }
}, BURLESON);

const errors = [];
page.on('pageerror', (e) => errors.push({ type: 'pageerror', msg: e.message }));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push({ type: 'console', msg: m.text() });
});

const resp = await page.goto(STAGING, { waitUntil: 'domcontentloaded', timeout: 45000 });
note('loaded', { status: resp?.status(), url: page.url() });

await page.waitForFunction(
  () =>
    Boolean(globalThis.__gmriAtlas?.voice?.loop?.onText) &&
    Boolean(document.querySelector('input.gmri-command, #gev-chat-input')),
  { timeout: 90000 },
);
await new Promise((r) => setTimeout(r, 1500));

const boot = await page.evaluate(() => ({
  url: location.href,
  search: location.search,
  atlasFlag: localStorage.getItem('gmri.atlas'),
  laya: localStorage.getItem('gmri.voice.laya'),
  asr: localStorage.getItem('gmri.voice.asr'),
  tts: localStorage.getItem('gmri.voice.tts'),
  route: localStorage.getItem('gmri.voice.route'),
  hasShell: Boolean(globalThis.__gmriAtlas?.shell),
  hasLoop: typeof globalThis.__gmriAtlas?.voice?.loop?.onText === 'function',
  atlasBar: Boolean(document.querySelector('input.gmri-command')),
  chatInput: Boolean(document.querySelector('#gev-chat-input')),
}));
note('boot', boot);

const bodyText = () =>
  page.evaluate(() => {
    const receipt = document.querySelector('.gmri-receipt')?.textContent || '';
    const chat = document.querySelector('#gev-chat-panel')?.innerText || '';
    const status = document.querySelector('#gev-chat-status')?.textContent || '';
    return `${receipt}\n${status}\n${chat}`;
  });

const usedChat = await page.evaluate(() => {
  const chat = document.querySelector('#gev-chat-input');
  return Boolean(chat && chat.offsetParent !== null);
});

async function typeInto(selector, text) {
  await page.waitForSelector(selector, { timeout: 15000 });
  await page.click(selector, { clickCount: 3 });
  await page.keyboard.press('Backspace');
  await page.type(selector, text, { delay: 15 });
}

async function pressGo() {
  if (usedChat) {
    await page.evaluate(() => {
      const btn = document.querySelector(
        '[data-action="chat-submit"], #gev-chat-send, button[type="submit"]',
      );
      if (btn) btn.click();
    });
  } else {
    await page.evaluate(() => {
      document.querySelector('form.gmri-voicebar')?.requestSubmit?.();
    });
  }
}

const field = usedChat ? '#gev-chat-input' : 'input.gmri-command';
note(usedChat ? 'using visible GEV CHAT' : 'using Atlas command bar (chat not visible)');
await typeInto(field, PHRASE);
await pressGo();

const confirmOk = await page
  .waitForFunction(() => {
    const receipt = document.querySelector('.gmri-receipt')?.textContent || '';
    const chat = document.querySelector('#gev-chat-panel')?.innerText || '';
    const status = document.querySelector('#gev-chat-status')?.textContent || '';
    const text = `${receipt}\n${chat}\n${status}`;
    if (/OPENAI_API_KEY|GEMINI|Provider Settings/i.test(text)) return 'KEY_ERROR';
    if (/Confirm\?/i.test(text) && /Cook Children|Fort Worth|route/i.test(text))
      return 'CONFIRM';
    return false;
  }, { timeout: 90000 })
  .then((h) => h.jsonValue())
  .catch(async (e) => {
    note('confirm wait failed', { error: String(e), text: await bodyText() });
    return 'TIMEOUT';
  });

const afterPhrase = await bodyText();
note('after phrase', { confirmOk, text: afterPhrase.slice(0, 800) });

if (confirmOk !== 'CONFIRM') {
  await page.screenshot({ path: `${OUT}/fail-confirm.png`, fullPage: true });
  writeFileSync(
    `${OUT}/result.json`,
    JSON.stringify({ ok: false, confirmOk, boot, afterPhrase, errors, log }, null, 2),
  );
  await browser.close();
  process.exit(1);
}

// Give the stubbed read-back TTS a moment to finish so the confirm window is open.
await new Promise((r) => setTimeout(r, 500));

await typeInto(field, 'yes');
await pressGo();
const typedYes = page.evaluate(async () => {
  const ev = await globalThis.__gmriAtlas.voice.loop.onText('yes', {
    requireWake: false,
    confirmMs: 180000,
  });
  return {
    type: ev?.type,
    status: ev?.receipt?.status,
    say: ev?.receipt?.say || ev?.say || ev?.text || '',
  };
});

const yesOk = await page
  .waitForFunction(() => {
    const receipt = document.querySelector('.gmri-receipt');
    const text = `${receipt?.textContent || ''}\n${document.querySelector('#gev-chat-panel')?.innerText || ''}`;
    if (/OPENAI_API_KEY|GEMINI|Provider Settings/i.test(text)) return 'KEY_ERROR';
    if (receipt?.getAttribute('data-status') === 'done') return 'DONE';
    if (
      /Route .*Cook Children|drawn|minutes|live guidance|following the route|Done\./i.test(text) &&
      !/Confirm\?/.test(receipt?.textContent || '')
    )
      return 'DONE';
    return false;
  }, { timeout: 60000 })
  .then((h) => h.jsonValue())
  .catch(async (e) => {
    let ev = null;
    try {
      ev = await typedYes;
    } catch (err) {
      ev = { error: String(err) };
    }
    note('yes wait failed', { error: String(e), ev, text: await bodyText() });
    return 'TIMEOUT';
  });

let yesEvent = null;
try {
  yesEvent = await Promise.race([
    typedYes,
    new Promise((resolve) => setTimeout(() => resolve({ type: 'pending' }), 5000)),
  ]);
} catch (err) {
  yesEvent = { error: String(err) };
}

const afterYes = await bodyText();
const atlasState = await page.evaluate(() => ({
  status: document.querySelector('.gmri-receipt')?.getAttribute('data-status') || '',
  receipt: document.querySelector('.gmri-receipt')?.textContent || '',
  atlasFlag: localStorage.getItem('gmri.atlas'),
}));
note('after yes', { yesOk, yesEvent, ...atlasState, text: afterYes.slice(0, 800) });

await page.screenshot({ path: `${OUT}/after-yes.png`, fullPage: true });

const keyLeak = /OPENAI_API_KEY|GEMINI_API_KEY|Needs OPENAI|Provider Settings/i.test(
  `${afterPhrase}\n${afterYes}`,
);
const ok =
  confirmOk === 'CONFIRM' &&
  (yesOk === 'DONE' || yesEvent?.status === 'done' || yesEvent?.type === 'done') &&
  !keyLeak &&
  boot.atlasFlag === '1';
writeFileSync(
  `${OUT}/result.json`,
  JSON.stringify(
    { ok, confirmOk, yesOk, yesEvent, keyLeak, boot, afterPhrase, afterYes, atlasState, errors, log },
    null,
    2,
  ),
);
console.log(ok ? 'VERIFY_OK' : 'VERIFY_FAIL');
await browser.close();
process.exit(ok ? 0 : 1);
