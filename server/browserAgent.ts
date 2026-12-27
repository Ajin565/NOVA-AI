import fs from 'fs';
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright-core';
import { assertSafePublicUrl } from './security';
import type { BrowserSnapshot } from './types';

const CHROMIUM_CANDIDATES = [
  '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
];

export function detectChromiumExecutable(): string | null {
  for (const candidate of CHROMIUM_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // Continue checking
    }
  }
  return null;
}

interface OwnerBrowserSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  lastUsedAt: number;
  idleTimer: NodeJS.Timeout | null;
}

const IDLE_TIMEOUT_MS = 5 * 60_000;
const sessions = new Map<string, OwnerBrowserSession>();

function touchIdleTimer(ownerUid: string, session: OwnerBrowserSession) {
  session.lastUsedAt = Date.now();
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    void closeBrowserSession(ownerUid);
  }, IDLE_TIMEOUT_MS);
  session.idleTimer.unref?.();
}

async function getOrCreateSession(ownerUid: string): Promise<OwnerBrowserSession> {
  const existing = sessions.get(ownerUid);
  if (existing && existing.browser.isConnected() && !existing.page.isClosed()) {
    touchIdleTimer(ownerUid, existing);
    return existing;
  }

  const executablePath = detectChromiumExecutable();
  if (!executablePath) {
    throw new Error('Playwright Chromium executable was not found on this runtime.');
  }

  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu-sandbox',
      '--no-zygote',
    ],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    locale: 'en-US',
    extraHTTPHeaders: {
      'Accept-Language': 'en-US,en;q=0.9',
    },
    javaScriptEnabled: true,
  });

  // Strict SSRF route interception: block private/loopback/metadata IPs & non-web schemes
  await context.route('**/*', async (route) => {
    const reqUrl = route.request().url();
    if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
      await route.continue();
      return;
    }
    try {
      const parsed = new URL(reqUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        await route.abort('blockedbyclient');
        return;
      }
      // Only perform DNS check on document/xhr/fetch to keep static CDN assets snappy,
      // while checking literal IP/hostname rules on every request.
      const host = parsed.hostname.toLowerCase();
      if (
        host === 'localhost' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        host === 'metadata.google.internal' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        host === '169.254.169.254'
      ) {
        await route.abort('blockedbyclient');
        return;
      }
      const rType = route.request().resourceType();
      if (rType === 'document' || rType === 'fetch' || rType === 'xhr' || rType === 'websocket') {
        await assertSafePublicUrl(reqUrl);
      }
      await route.continue();
    } catch {
      await route.abort('blockedbyclient');
    }
  });

  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(20_000);

  const session: OwnerBrowserSession = {
    browser,
    context,
    page,
    lastUsedAt: Date.now(),
    idleTimer: null,
  };
  touchIdleTimer(ownerUid, session);
  sessions.set(ownerUid, session);

  browser.on('disconnected', () => {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    sessions.delete(ownerUid);
  });

  return session;
}

export async function closeBrowserSession(ownerUid: string): Promise<void> {
  const session = sessions.get(ownerUid);
  if (!session) return;
  sessions.delete(ownerUid);
  if (session.idleTimer) clearTimeout(session.idleTimer);
  try {
    await session.context.close();
  } catch {
    // Ignore close errors
  }
  try {
    await session.browser.close();
  } catch {
    // Ignore close errors
  }
}

async function captureSnapshot(page: Page, includeScreenshot = true): Promise<BrowserSnapshot> {
  const url = page.url();
  let title = '';
  let textPreview = '';
  let interactiveCount = 0;

  try {
    title = await page.title();
  } catch {
    title = '';
  }

  try {
    const info = await page.evaluate(() => {
      const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
      const interactives = document.querySelectorAll('a, button, input, textarea, select, [role="button"]');
      return {
        textPreview: bodyText.slice(0, 2200),
        interactiveCount: interactives.length,
      };
    });
    textPreview = info.textPreview;
    interactiveCount = info.interactiveCount;
  } catch {
    textPreview = '';
  }

  const lowerText = `${title} ${textPreview}`.toLowerCase();
  const captchaDetected =
    lowerText.includes('verify you are human') ||
    lowerText.includes('unusual traffic') ||
    lowerText.includes('i am not a robot') ||
    lowerText.includes('recaptcha') ||
    lowerText.includes('cloudflare') && lowerText.includes('checking your browser');

  const loginWallDetected =
    (url.includes('accounts.google.com') || url.includes('/login') || url.includes('/signin')) &&
    (lowerText.includes('sign in') || lowerText.includes('log in'));

  let screenshotDataUrl: string | undefined;
  if (includeScreenshot) {
    try {
      const buf = await page.screenshot({ type: 'jpeg', quality: 68, fullPage: false });
      screenshotDataUrl = `data:image/jpeg;base64,${buf.toString('base64')}`;
    } catch {
      screenshotDataUrl = undefined;
    }
  }

  return {
    url,
    title,
    textPreview,
    interactiveCount,
    captchaDetected,
    loginWallDetected,
    screenshotDataUrl,
    capturedAt: new Date().toISOString(),
  };
}

async function findFirstVisible(locator: Locator, maxCheck = 6): Promise<Locator | null> {
  try {
    const count = Math.min(await locator.count(), maxCheck);
    for (let i = 0; i < count; i++) {
      const candidate = locator.nth(i);
      if (await candidate.isVisible().catch(() => false)) {
        return candidate;
      }
    }
  } catch {
    // Ignore invalid selector or detached DOM race
  }
  return null;
}

const SEARCH_INPUT_FALLBACKS = [
  'input[name="search_query"]',
  'input.ytSearchboxComponentInput',
  'textarea[name="q"]',
  'input[name="q"]',
  'input[type="search"]',
  '[role="search"] input',
  '[role="search"] textarea',
  'input[role="combobox"]',
  'textarea[role="combobox"]',
  'input[placeholder*="search" i]',
  'input[aria-label*="search" i]',
  'textarea[aria-label*="search" i]',
];

async function resolveSmartLocator(page: Page, selector: string): Promise<Locator> {
  const trimmed = selector.trim();
  // Try visible CSS selector match first
  if (/^[#.[\]]|>>|=|:nth|input|button|textarea|select|a\[/i.test(trimmed)) {
    const direct = await findFirstVisible(page.locator(trimmed));
    if (direct) return direct;
  }

  const candidates: Locator[] = [
    page.getByPlaceholder(trimmed, { exact: false }),
    page.getByLabel(trimmed, { exact: false }),
    page.getByRole('button', { name: trimmed }),
    page.getByRole('link', { name: trimmed }),
    page.getByRole('combobox', { name: trimmed }),
    page.getByRole('searchbox', { name: trimmed }),
    page.getByText(trimmed, { exact: false }),
  ];

  for (const loc of candidates) {
    const visible = await findFirstVisible(loc);
    if (visible) return visible;
  }

  return page.locator(trimmed).first();
}

async function resolveInputLocator(page: Page, selector: string): Promise<Locator> {
  const trimmed = selector.trim();
  // 1. Direct visible CSS selector match
  if (/^[#.[\]]|>>|=|:nth|input|textarea|select/i.test(trimmed)) {
    const direct = await findFirstVisible(page.locator(trimmed));
    if (direct) return direct;
  }

  // 2. Semantic visible input match
  const semantic: Locator[] = [
    page.getByPlaceholder(trimmed, { exact: false }),
    page.getByLabel(trimmed, { exact: false }),
    page.getByRole('searchbox', { name: trimmed }),
    page.getByRole('combobox', { name: trimmed }),
    page.getByRole('textbox', { name: trimmed }),
  ];
  for (const loc of semantic) {
    const visible = await findFirstVisible(loc);
    if (visible) return visible;
  }

  // 3. Modern site search-box fallbacks (YouTube, Google, Wikipedia, GitHub, etc.)
  const looksLikeSearch = /search|query|find|q\b|textbox|input#search|search_query/i.test(trimmed);
  if (looksLikeSearch || !/^[#.[\]]/.test(trimmed)) {
    for (const css of SEARCH_INPUT_FALLBACKS) {
      const visible = await findFirstVisible(page.locator(css));
      if (visible) return visible;
    }
  }

  // 4. Last-resort visible text input on the page
  const anyVisibleInput = await findFirstVisible(
    page.locator('input[type="text"], input:not([type]), textarea')
  );
  if (anyVisibleInput) return anyVisibleInput;

  throw new Error(`Could not find a visible input matching "${trimmed}" on ${page.url()}.`);
}

const COMMON_SITES: Record<string, string> = {
  youtube: 'https://www.youtube.com',
  google: 'https://www.google.com',
  wikipedia: 'https://www.wikipedia.org',
  github: 'https://github.com',
  gmail: 'https://mail.google.com',
  reddit: 'https://www.reddit.com',
  twitter: 'https://x.com',
  x: 'https://x.com',
  instagram: 'https://www.instagram.com',
  facebook: 'https://www.facebook.com',
  linkedin: 'https://www.linkedin.com',
  amazon: 'https://www.amazon.in',
  news: 'https://news.google.com',
};

export async function browserNavigate(ownerUid: string, rawUrl: string): Promise<BrowserSnapshot> {
  let targetUrl = rawUrl.trim();
  if (!targetUrl) {
    throw new Error('URL is required for browser navigation.');
  }
  const normalizedKey = targetUrl.toLowerCase().replace(/\s+/g, '');
  if (COMMON_SITES[normalizedKey]) {
    targetUrl = COMMON_SITES[normalizedKey];
  } else if (!/^https?:\/\//i.test(targetUrl)) {
    targetUrl = targetUrl.includes('.') ? `https://${targetUrl}` : `https://www.${normalizedKey}.com`;
  }

  // Strict SSRF validation before launching or navigating
  const safeUrl = await assertSafePublicUrl(targetUrl);
  const session = await getOrCreateSession(ownerUid);

  await session.page.goto(safeUrl.toString(), {
    waitUntil: 'domcontentloaded',
    timeout: 22_000,
  });
  await session.page.waitForTimeout(900);
  touchIdleTimer(ownerUid, session);
  return captureSnapshot(session.page, true);
}

export async function browserClick(ownerUid: string, selector: string): Promise<BrowserSnapshot> {
  const session = await getOrCreateSession(ownerUid);
  const locator = await resolveSmartLocator(session.page, selector);
  await locator.click({ timeout: 10_000 });
  await session.page.waitForTimeout(900);
  touchIdleTimer(ownerUid, session);
  return captureSnapshot(session.page, true);
}

export async function browserType(
  ownerUid: string,
  selector: string,
  text: string,
  submit = false
): Promise<BrowserSnapshot> {
  const session = await getOrCreateSession(ownerUid);
  const locator = await resolveInputLocator(session.page, selector);
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
    await locator.click({ timeout: 4_000 });
  } catch {
    await locator.focus({ timeout: 3_000 }).catch(() => {});
  }
  await locator.fill(text, { timeout: 6_000 });
  if (submit) {
    await locator.press('Enter');
    await session.page.waitForTimeout(1500);
  } else {
    await session.page.waitForTimeout(350);
  }
  touchIdleTimer(ownerUid, session);
  return captureSnapshot(session.page, true);
}

export async function browserScroll(
  ownerUid: string,
  direction: 'up' | 'down' | 'top' | 'bottom' = 'down',
  amount = 650
): Promise<BrowserSnapshot> {
  const session = await getOrCreateSession(ownerUid);
  const px = Math.max(100, Math.min(3000, amount));
  await session.page.evaluate(
    ({ dir, delta }) => {
      if (dir === 'top') window.scrollTo(0, 0);
      else if (dir === 'bottom') window.scrollTo(0, document.body.scrollHeight);
      else if (dir === 'up') window.scrollBy(0, -delta);
      else window.scrollBy(0, delta);
    },
    { dir: direction, delta: px }
  );
  await session.page.waitForTimeout(450);
  touchIdleTimer(ownerUid, session);
  return captureSnapshot(session.page, true);
}

export async function browserPress(ownerUid: string, key: string): Promise<BrowserSnapshot> {
  const session = await getOrCreateSession(ownerUid);
  const allowedKey = key.trim().slice(0, 32) || 'Enter';
  await session.page.keyboard.press(allowedKey);
  await session.page.waitForTimeout(700);
  touchIdleTimer(ownerUid, session);
  return captureSnapshot(session.page, true);
}

export async function browserScreenshot(ownerUid: string): Promise<BrowserSnapshot> {
  const session = await getOrCreateSession(ownerUid);
  touchIdleTimer(ownerUid, session);
  return captureSnapshot(session.page, true);
}

export async function browserReadPage(ownerUid: string): Promise<{
  url: string;
  title: string;
  text: string;
  links: Array<{ text: string; href: string }>;
  inputs: Array<{ tag: string; name: string; placeholder: string; type: string }>;
}> {
  const session = await getOrCreateSession(ownerUid);
  touchIdleTimer(ownerUid, session);
  const url = session.page.url();
  const title = await session.page.title().catch(() => '');

  const data = await session.page.evaluate(() => {
    const text = (document.body?.innerText || '').replace(/\n\s*\n+/g, '\n\n').trim().slice(0, 12000);
    const links = Array.from(document.querySelectorAll('a[href]'))
      .slice(0, 30)
      .map((a) => ({
        text: (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
        href: (a as HTMLAnchorElement).href,
      }))
      .filter((l) => l.text && /^https?:\/\//i.test(l.href));
    const inputs = Array.from(document.querySelectorAll('input, textarea, select'))
      .slice(0, 20)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        name: el.getAttribute('name') || el.id || '',
        placeholder: el.getAttribute('placeholder') || el.getAttribute('aria-label') || '',
        type: el.getAttribute('type') || '',
      }));
    return { text, links, inputs };
  });

  return { url, title, ...data };
}

export function hasActiveBrowserSession(ownerUid: string): boolean {
  const s = sessions.get(ownerUid);
  return Boolean(s && s.browser.isConnected() && !s.page.isClosed());
}
