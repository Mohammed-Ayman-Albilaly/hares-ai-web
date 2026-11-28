import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';

/**
 * Screenshots of the web platform for the GP2 report (section 12.6, User Interface).
 *
 *   pnpm gp2:screenshots
 *
 * Steps, the same way as the browser tests (e2e/run.ts), so the development database is never used:
 *   1. a throwaway `hares_test_*` database on the local PostgreSQL (migrations, roles, seed), filled with the
 *      GP2 demonstration data (`seedGp2Demo`, the code behind `pnpm --filter api seed:gp2-demo`);
 *   2. the real API on :3300 and the built web app on :1620 (vite preview, /api proxied to the API);
 *   3. Chromium at 1440 x 900, device scale factor 2, light theme, English (the last figure in Arabic);
 *   4. one PNG per figure in docs/gp2-evidence/screenshots/, and README.md there describing the run;
 *   5. servers stopped and the database dropped, whatever the result.
 *
 * Everything shown is synthetic: fictional people under example.test, no prompt text anywhere.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** dotenv and the Prisma adapter are dependencies of the API package, not of the repository root. */
const fromApi = (name: string) => import(pathToFileURL(createRequire(path.join(ROOT, 'api', 'package.json')).resolve(name)).href);
const OUT = path.join(ROOT, 'docs', 'gp2-evidence', 'screenshots');
const API_PORT = 3300;
const WEB_PORT = 1620;
const WEB_URL = `http://localhost:${WEB_PORT}`;
const PASSWORD = 'Demo#Pass123';
const DOMAIN = 'example.test';
const VIEWPORT = { width: 1440, height: 900 };
const RULES_HEIGHT = 1250;

const accounts = {
  employee: `human-resources.user1@${DOMAIN}`,
  deptAdmin: `human-resources.admin@${DOMAIN}`,
  sysAdmin: `admin.demo@${DOMAIN}`,
} as const;

interface Shot {
  file: string;
  account: string;
  route: string;
  note: string;
  fullPage: boolean;
}
const shots: Shot[] = [];

// ---------------------------------------------------------------------------- servers

const children: ChildProcess[] = [];
const tails = new Map<string, string[]>();
let stopping = false;

function start(name: string, cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): void {
  const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const tail: string[] = [];
  tails.set(name, tail);
  const keep = (b: Buffer) => {
    tail.push(...b.toString().split('\n').filter(Boolean));
    if (tail.length > 40) tail.splice(0, tail.length - 40);
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  child.on('exit', (code) => {
    if (!stopping && code !== 0 && code !== null) console.error(`[shots] ${name} exited with ${code}:\n${tail.join('\n')}`);
  });
  children.push(child);
}

function assertPortFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error(`Port ${port} is already in use. Stop whatever runs there and try again.`));
    });
    socket.once('error', () => resolve());
  });
}

async function waitFor(url: string, what: string, ms = 90_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  const out = [...tails.entries()].map(([n, t]) => `--- ${n} ---\n${t.slice(-15).join('\n')}`).join('\n');
  throw new Error(`${what} did not start within ${ms / 1000}s (${url})\n${out}`);
}

function stopAll(): void {
  stopping = true;
  for (const c of children) {
    if (c.pid && !c.killed) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
      else c.kill('SIGTERM');
    }
  }
}

/** Throwaway database with the GP2 demo organisation. Returns its URLs and a function that drops it. */
async function startDemoDatabase(): Promise<{ env: { DATABASE_URL: string; APP_DATABASE_URL: string }; stop: () => Promise<void> }> {
  const dotenv = (await fromApi('dotenv')) as typeof import('dotenv');
  dotenv.config({ path: path.join(ROOT, 'api', '.env') });
  const { default: setup } = await import('../api/src/test/global-setup');
  const teardown = await setup();
  const url = process.env.DATABASE_URL;
  const appUrl = process.env.APP_DATABASE_URL;
  if (!url || !appUrl) throw new Error('The local database is not reachable (is Docker running? is api/.env filled?).');
  for (const u of [url, appUrl]) {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(u).hostname)) throw new Error('Refusing to use a database that is not local.');
  }

  const { PrismaPg } = (await fromApi('@prisma/adapter-pg')) as typeof import('@prisma/adapter-pg');
  const { PrismaClient } = await import('../api/src/prisma/generated/client');
  const { seedGp2Demo } = await import('../api/src/dev-seed/gp2-demo');
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  try {
    const r = await seedGp2Demo(prisma, { domain: DOMAIN });
    console.log(`[shots] demo data: ${r.departments} departments, ${r.users} users, ${r.logsCreated + r.topicLogsCreated} events`);
  } finally {
    await prisma.$disconnect();
  }
  return { env: { DATABASE_URL: url, APP_DATABASE_URL: appUrl }, stop: async () => void (await teardown?.()) };
}

// ---------------------------------------------------------------------------- browser helpers

async function newContext(browser: Browser, opts: { lang?: 'en' | 'ar'; theme?: 'light' | 'dark'; width?: number; height?: number } = {}): Promise<BrowserContext> {
  const lang = opts.lang ?? 'en';
  const theme = opts.theme ?? 'light';
  const mobile = (opts.width ?? VIEWPORT.width) < 768;
  const context = await browser.newContext({
    baseURL: WEB_URL,
    viewport: { width: opts.width ?? VIEWPORT.width, height: opts.height ?? VIEWPORT.height },
    deviceScaleFactor: 2,
    isMobile: mobile,
    hasTouch: mobile,
    colorScheme: theme,
    locale: lang === 'ar' ? 'ar-SA' : 'en-US',
    timezoneId: 'Asia/Riyadh',
  });
  // The app reads its language and theme from these keys before the first paint.
  await context.addInitScript(
    ([l, t]) => {
      localStorage.setItem('hares.lang', l);
      localStorage.setItem('hares.theme', t);
    },
    [lang, theme] as const,
  );
  return context;
}

/** Sign in through the API (the refresh cookie lands in the context; the next page load restores the session). */
async function signIn(page: Page, email: string): Promise<void> {
  const res = await page.request.post('/api/auth/login', { data: { email, password: PASSWORD }, headers: { Origin: WEB_URL } });
  if (res.status() !== 200) throw new Error(`sign-in of ${email} failed (${res.status()})`);
}

/** Wait until the screen is fully drawn: requests done, fonts ready, no skeleton, charts finished animating. */
async function settled(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('.skeleton')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(1200); // chart animations
  await page.mouse.move(0, 0); // no hover state or tooltip in the picture
}

async function open(page: Page, route: string): Promise<void> {
  await page.goto(route);
  await page.locator('h1').first().waitFor();
  await settled(page);
}

async function shot(page: Page, s: Omit<Shot, 'fullPage'> & { fullPage?: boolean }): Promise<void> {
  await settled(page);
  await page.screenshot({ path: path.join(OUT, s.file), fullPage: s.fullPage ?? false, animations: 'disabled' });
  shots.push({ ...s, fullPage: s.fullPage ?? false });
  console.log(`[shots] ${s.file}`);
}

// ---------------------------------------------------------------------------- the figures

async function capture(browser: Browser): Promise<void> {
  // 1. Landing page, as a visitor.
  {
    const ctx = await newContext(browser);
    const page = await ctx.newPage();
    await open(page, '/');
    await shot(page, { file: 'ui-landing.png', account: 'nobody (visitor)', route: '/', note: '' });

    // 2. Registration, right after sending the request (the database is new on every run, so the address is free).
    await page.goto('/register');
    await page.locator('h1').first().waitFor();
    await page.getByLabel('Full name').fill('Demo New Registrant');
    await page.getByLabel('Email').fill(`register.demo@${DOMAIN}`);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByLabel('Confirm password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Send request' }).click();
    await page.getByRole('heading', { name: 'Request received' }).waitFor();
    await shot(page, {
      file: 'ui-register.png',
      account: `nobody; registers register.demo@${DOMAIN} through the form`,
      route: '/register (after "Send request")',
      note: 'Captured right after registering through the form (the request allows either).',
    });
    await ctx.close();
  }

  // 3-4. Employee.
  {
    const ctx = await newContext(browser);
    const page = await ctx.newPage();
    await signIn(page, accounts.employee);
    await open(page, '/dashboard');
    await shot(page, { file: 'ui-user-dash.png', account: accounts.employee, route: '/dashboard', note: '' });
    await open(page, '/activity');
    await shot(page, {
      file: 'ui-activity.png',
      account: accounts.employee,
      route: '/activity',
      note: 'Activity and blocked prompts are two screens (/activity and /blocked); /activity is shown because it holds all risk levels.',
    });
    await ctx.close();
  }

  // 5-6. Department Admin (Human Resources: the department with the TOPIC rule in effect).
  {
    const ctx = await newContext(browser);
    const page = await ctx.newPage();
    await signIn(page, accounts.deptAdmin);
    await open(page, '/dashboard');
    await shot(page, { file: 'ui-dept-dash.png', account: accounts.deptAdmin, route: '/dashboard', note: '' });
    await ctx.close();
  }

  // 6-12. System Admin.
  {
    const ctx = await newContext(browser);
    const page = await ctx.newPage();
    await signIn(page, accounts.sysAdmin);

    await open(page, '/admin/dashboard');
    await shot(page, { file: 'ui-admin-dash.png', account: accounts.sysAdmin, route: '/admin/dashboard', note: '' });

    await open(page, '/admin/logs');
    await page.getByLabel('Risk level').selectOption('MEDIUM');
    await page.getByLabel('Action', { exact: true }).selectOption('WARNED');
    await expect(page.getByText(/^Rule: /).first()).toBeVisible({ timeout: 15_000 });
    await shot(page, {
      file: 'ui-logs.png',
      account: accounts.sysAdmin,
      route: '/admin/logs (filters: risk Medium, action Warned)',
      note: '',
    });

    await open(page, '/admin/pending');
    await shot(page, { file: 'ui-pending.png', account: accounts.sysAdmin, route: '/admin/pending', note: '' });

    await open(page, '/admin/users');
    const row = page.getByRole('row').filter({ hasText: accounts.employee });
    await row.getByRole('button', { name: /^Manage / }).click();
    await page.getByRole('dialog').waitFor();
    await shot(page, {
      file: 'ui-users.png',
      account: accounts.sysAdmin,
      route: `/admin/users, "Manage" on ${accounts.employee}`,
      note: '',
    });
    await page.keyboard.press('Escape');

    // The matrix is the third section of the policy page: scroll it to the top of the window.
    await open(page, '/admin/policy');
    await page.getByRole('heading', { name: 'Compare departments' }).evaluate((h) => {
      h.scrollIntoView({ block: 'start' });
      window.scrollBy(0, -130); // keep the section title clear of the sticky top bar
    });
    await shot(page, {
      file: 'ui-policy.png',
      account: accounts.sysAdmin,
      route: '/admin/policy, scrolled to the "Compare departments" section',
      note: 'The matrix is a section of the policy page, below the organisation policy and the department editor; the window is scrolled to it.',
    });

    // The rule form is taller than 900 px: a taller window shows type, both descriptions, sensitivity, risk and action.
    await page.setViewportSize({ width: VIEWPORT.width, height: RULES_HEIGHT });
    await open(page, '/admin/rules');
    await page.getByRole('button', { name: 'Edit rule Demo layoff plans' }).click();
    await page.getByRole('dialog').waitFor();
    await shot(page, {
      file: 'ui-rules.png',
      account: accounts.sysAdmin,
      route: '/admin/rules, "Edit" on the TOPIC rule "Demo layoff plans"',
      note: `Viewport 1440 x ${RULES_HEIGHT} instead of 1440 x 900, so the whole form down to the action fits; the dialog covers most of the rule list behind it.`,
    });
    await page.keyboard.press('Escape');
    await page.setViewportSize(VIEWPORT);

    await open(page, '/admin/audit');
    await shot(page, { file: 'ui-audit.png', account: accounts.sysAdmin, route: '/admin/audit', note: '' });
    await ctx.close();
  }

  // 13. System Admin dashboard in Arabic.
  {
    const ctx = await newContext(browser, { lang: 'ar' });
    const page = await ctx.newPage();
    await signIn(page, accounts.sysAdmin);
    await open(page, '/admin/dashboard');
    await shot(page, { file: 'ui-arabic.png', account: accounts.sysAdmin, route: '/admin/dashboard (Arabic)', note: '' });
    await ctx.close();
  }

  // Optional: dark theme and phone width.
  {
    const ctx = await newContext(browser, { theme: 'dark' });
    const page = await ctx.newPage();
    await signIn(page, accounts.sysAdmin);
    await open(page, '/admin/dashboard');
    await shot(page, { file: 'ui-dark.png', account: accounts.sysAdmin, route: '/admin/dashboard (dark theme)', note: 'Optional figure.' });
    await ctx.close();
  }
  {
    const ctx = await newContext(browser, { width: 390, height: 844 });
    const page = await ctx.newPage();
    await signIn(page, accounts.employee);
    await open(page, '/dashboard');
    await shot(page, {
      file: 'ui-mobile.png',
      account: accounts.employee,
      route: '/dashboard (390 x 844, phone)',
      note: 'Optional figure. Viewport 390 x 844 instead of 1440 x 900.',
    });
    await ctx.close();
  }
}

// ---------------------------------------------------------------------------- README

function git(...args: string[]): string {
  return spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
}

function writeReadme(browserVersion: string): void {
  const commit = git('rev-parse', '--short', 'HEAD');
  const subject = git('log', '-1', '--format=%s');
  const dirty = git('status', '--porcelain', '--', 'web', 'api', 'contract') !== '';
  const lines = [
    '# GP2 report screenshots (section 12.6, User Interface)',
    '',
    `- Commit: \`${commit}\` (${subject})${dirty ? ', with uncommitted changes in web/, api/ or contract/' : ''}`,
    `- Date: ${new Date().toISOString().slice(0, 10)}`,
    `- Browser: Chromium ${browserVersion} (Playwright, headless)`,
    '- Viewport 1440 x 900, device scale factor 2 (PNG files are 2880 x 1800), light theme, English, time zone Asia/Riyadh,',
    '  unless the line says otherwise. Viewport captures, not full pages, unless the line says "full page".',
    '- Data: a throwaway local database filled with `seedGp2Demo` (the code behind `pnpm --filter api seed:gp2-demo`),',
    `  dropped after the run. Fictional people under \`${DOMAIN}\`, password \`${PASSWORD}\`, no prompt text.`,
    '  The development database is not used. The images are not edited.',
    '',
    'Run again (Docker Desktop running, `api/.env` filled, ports 3300 and 1620 free):',
    '',
    '```',
    'pnpm gp2:screenshots',
    '```',
    '',
    '| File | Account | Route | Differs from the request |',
    '| --- | --- | --- | --- |',
    ...shots.map((s) => `| \`${s.file}\` | ${s.account} | ${s.route}${s.fullPage ? ' (full page)' : ''} | ${s.note || '-'} |`),
    '',
  ];
  writeFileSync(path.join(OUT, 'README.md'), lines.join('\n'));
}

// ---------------------------------------------------------------------------- main

async function main(): Promise<number> {
  await assertPortFree(API_PORT);
  await assertPortFree(WEB_PORT);
  mkdirSync(OUT, { recursive: true });
  const db = await startDemoDatabase();
  let browser: Browser | undefined;
  try {
    const build = spawnSync('pnpm', ['--filter', 'web', 'build'], { cwd: ROOT, encoding: 'utf8', shell: true });
    if (build.status !== 0) throw new Error(`web build failed:\n${build.stdout}\n${build.stderr}`);

    const tsxCli = path.join(ROOT, 'api', 'node_modules', 'tsx', 'dist', 'cli.mjs');
    start('api', process.execPath, [tsxCli, 'src/main.ts'], path.join(ROOT, 'api'), {
      ...process.env,
      ...db.env,
      PORT: String(API_PORT),
      NODE_ENV: 'development',
      JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
      CORS_ORIGIN: WEB_URL,
      WEB_BASE_URL: WEB_URL,
      RATE_LIMITS: 'off',
      JOBS: 'off',
    });
    const viteCli = path.join(ROOT, 'web', 'node_modules', 'vite', 'bin', 'vite.js');
    start('web', process.execPath, [viteCli, 'preview', '--port', String(WEB_PORT), '--strictPort', '--host', 'localhost'], path.join(ROOT, 'web'), {
      ...process.env,
      API_URL: `http://localhost:${API_PORT}`,
    });
    await waitFor(`http://localhost:${API_PORT}/api/health`, 'API');
    await waitFor(WEB_URL, 'web app');

    browser = await chromium.launch();
    await capture(browser);
    writeReadme(browser.version());
    console.log(`[shots] ${shots.length} files in ${path.relative(ROOT, OUT)}`);
    return 0;
  } finally {
    await browser?.close().catch(() => {});
    stopAll();
    await new Promise((r) => setTimeout(r, 1000));
    await db.stop().catch((e) => console.error('[shots] could not drop the database:', e));
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopAll();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  });
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    stopAll();
    process.exit(1);
  });
