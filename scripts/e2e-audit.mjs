#!/usr/bin/env node
// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.E2E_PORT || 3477);
const BASE = `http://127.0.0.1:${PORT}`;
const SCREENSHOT_DIR = process.env.E2E_SHOT_DIR || '';

// Read PIN from local .env.local (never hardcoded in repo)
let adminPin = process.env.ADMIN_PASSCODE || '';
if (!adminPin) {
  const envPath = path.join(ROOT, '.env.local');
  if (fs.existsSync(envPath)) {
    const m = fs.readFileSync(envPath, 'utf8').match(/^\s*ADMIN_PASSCODE\s*=\s*(.+)\s*$/m);
    if (m) adminPin = m[1].trim().replace(/^["']|["']$/g, '');
  }
}
if (!adminPin) {
  console.error('FAIL: ADMIN_PASSCODE not found in env or .env.local');
  process.exit(1);
}

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(BASE + '/favicon.svg');
      if (r.ok) return;
    } catch {}
    await sleep(250);
  }
  throw new Error('Dev server did not start in time');
}

const server = spawn(process.execPath, [path.join(ROOT, 'dev-server.mjs')], {
  cwd: ROOT,
  env: {...process.env, PORT: String(PORT)},
  stdio: ['ignore', 'pipe', 'pipe'],
});

const TABS = ['ringkasan', 'konten', 'komentar', 'inbox', 'rencana', 'bank', 'fyp', 'alur'];
const VIEWPORTS = [
  {name: 'desktop', width: 1440, height: 900},
  {name: 'tablet', width: 768, height: 1024},
  {name: 'mobile', width: 375, height: 812},
];

let failed = false;

/** @param {string} msg */
function fail(msg) {
  failed = true;
  console.error('FAIL:', msg);
}

/**
 * Audit every visible card/KPI/comment box on current tab for offside text or horizontal page overflow.
 * @param {import('playwright-core').Page} page
 * @param {string} label
 */
async function auditGeometry(page, label) {
  const issues = await page.evaluate(() => {
    /** @type {string[]} */
    const errs = [];
    const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
    if (docOverflow > 1) {
      errs.push(`Page horizontal overflow: scrollWidth=${document.documentElement.scrollWidth} > innerWidth=${window.innerWidth}`);
    }

    const scrollSkip = (/** @type {Element} */ el) =>
      Boolean(el.closest('.tbl, .chart, .heat, .wfwrap, svg'));

    // Check every visible card-like container for children overflowing horizontally beyond container bounds
    const containers = document.querySelectorAll('.kpi, .card, .citem, .creply, .cpost, .week, .banner');
    for (const box of containers) {
      const style = getComputedStyle(box);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const br = box.getBoundingClientRect();
      if (br.width === 0 || br.height === 0) continue;

      if (br.right > window.innerWidth + 1.5) {
        errs.push(`Container offside viewport (${box.className}): right=${Math.round(br.right)} > vw=${window.innerWidth}`);
      }

      const nodes = box.querySelectorAll('div, span, p, h1, h2, h3, h4, small, b, a, button, li, img');
      for (const el of nodes) {
        if (scrollSkip(el)) continue;
        const es = getComputedStyle(el);
        if (es.display === 'none' || es.visibility === 'hidden') continue;
        const er = el.getBoundingClientRect();
        if (er.width === 0 || er.height === 0) continue;

        // Check actual bounding box exceeds parent card right edge
        if (er.right > br.right + 2) {
          const txt = (el.textContent || '').trim().slice(0, 40);
          errs.push(`Offside child inside .${box.className}: "${txt}" right=${Math.round(er.right)} > box=${Math.round(br.right)}`);
        }

        // Check hidden-overflow clipping of non-ellipsis text elements (e.g. KPI subtext)
        const allowEllipsis = es.textOverflow === 'ellipsis' || es.overflowX === 'auto' || es.overflowX === 'scroll';
        if (!allowEllipsis && el.scrollWidth > el.clientWidth + 3 && el.clientWidth > 0) {
          const txt = (el.textContent || '').trim().slice(0, 50);
          errs.push(`Text clipped/overflowing inside <${el.tagName.toLowerCase()} class="${el.className}">: scrollW=${el.scrollWidth} > clientW=${el.clientWidth} "${txt}"`);
        }
      }
    }
    return errs;
  });

  if (issues.length) {
    for (const i of issues.slice(0, 12)) fail(`[${label}] ${i}`);
  } else {
    console.log(`PASS: Geometry & overflow clean [${label}]`);
  }
}

try {
  await waitForServer();
  console.log(`Server ready at ${BASE}`);

  // 1. Backend SSRF & Media proxy checks
  const ssrfResp = await fetch(`${BASE}/api/media?url=${encodeURIComponent('http://127.0.0.1:3477/api/zernio')}`);
  if (ssrfResp.status !== 400) fail(`SSRF guard expected 400, got ${ssrfResp.status}`);
  else console.log('PASS: /api/media SSRF guard blocks localhost (400)');

  const badHostResp = await fetch(`${BASE}/api/media?url=${encodeURIComponent('https://evil.example.com/a.jpg')}`);
  if (badHostResp.status !== 400) fail(`Host allowlist expected 400, got ${badHostResp.status}`);
  else console.log('PASS: /api/media host allowlist blocks untrusted domain (400)');

  // 1b. Autopilot PIN security, defaults, settings toggle, webhook test, & AI draft (zero emoji!)
  const apUnauth = await fetch(`${BASE}/api/autopilot`);
  if (apUnauth.status !== 401) fail(`/api/autopilot without PIN expected 401, got ${apUnauth.status}`);
  else console.log('PASS: /api/autopilot rejects unauthenticated request (401)');

  const apGet = await fetch(`${BASE}/api/autopilot`, {headers: {'x-admin-pin': adminPin}});
  const apJson = await apGet.json();
  if (!apGet.ok || !apJson.ok || apJson.settings?.autopilot_primary !== true || apJson.settings?.autopilot_subreply !== false || apJson.settings?.xray_autopilot !== true || apJson.settings?.xray_review_queue !== true || apJson.settings?.comment_to_dm_enabled !== false) {
    fail(`/api/autopilot defaults invalid: ${JSON.stringify(apJson.settings)}`);
  } else {
    console.log('PASS: /api/autopilot defaults verified (primary=ON, subreply=OFF, xray_auto=ON, xray_review=ON, comment_to_dm=OFF)');
  }

  const whBody = JSON.stringify({event: 'webhook.test'});
  let whSecret = process.env.ZERNIO_WEBHOOK_SECRET || '';
  if (!whSecret && fs.existsSync(path.join(ROOT, '.env.local'))) {
    const sm = fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8').match(/^\s*ZERNIO_WEBHOOK_SECRET\s*=\s*(.+)\s*$/m);
    if (sm) whSecret = sm[1].trim().replace(/^["']|["']$/g, '');
  }
  /** @type {Record<string, string>} */
  const whHeaders = {'Content-Type': 'application/json'};
  if (whSecret) {
    whHeaders['x-zernio-signature'] = 'sha256=' + crypto.createHmac('sha256', whSecret).update(whBody).digest('hex');
  }
  const whPing = await fetch(`${BASE}/api/webhook/zernio`, {
    method: 'POST',
    headers: whHeaders,
    body: whBody,
  });
  if (!whPing.ok) fail(`/api/webhook/zernio ping failed (${whPing.status})`);
  else console.log('PASS: /api/webhook/zernio HMAC-signed ping OK (200)');

  const draftResp = await fetch(`${BASE}/api/autopilot`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'x-admin-pin': adminPin},
    body: JSON.stringify({
      action: 'draft',
      post_caption: 'Gigi bungsu dicabut semua biar aman? Belum tentu.',
      platform: 'tiktok',
      comment_kind: 'primary',
      author: 'test_user',
      comment_text: 'aku gigi bungsu miring tapi ga sakit kak, perlu cabut ga?',
    }),
  });
  const draftJson = await draftResp.json();
  const hasEmoji = /\p{Extended_Pictographic}/u.test(draftJson.reply || '');
  const hasCta = String(draftJson.reply || '').endsWith('Jangan lupa follow faktagigi.id untuk konten edukasi selanjutnya kak.');
  if (!draftResp.ok || !draftJson.ok || !draftJson.reply || draftJson.reply.length < 40 || hasEmoji || !hasCta) {
    fail(`AI draft failed, contained emoji, or missed mandatory CTA: ${JSON.stringify(draftJson)}`);
  } else {
    console.log(`PASS: Live AI draft OK (${draftJson.modelUsed}, ${draftJson.reply.length} chars, 0 emoji, CTA verified)`);
  }

  // 2. Launch Playwright Chromium (system Chrome)
  const browser = await chromium.launch({channel: 'chrome', headless: true});

  for (const vp of VIEWPORTS) {
    const ctx = await browser.newContext({viewport: {width: vp.width, height: vp.height}});
    const page = await ctx.newPage();
    /** @type {string[]} */
    const consoleErrs = [];
    let allowExpected401 = false;
    page.on('pageerror', (e) => consoleErrs.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') {
        const txt = m.text();
        if (allowExpected401 && /status of 401/i.test(txt)) return;
        consoleErrs.push(`console.error: ${txt}`);
      }
    });

    await page.goto(BASE, {waitUntil: 'networkidle'});
    // Wait until KPIs load live numbers
    await page.waitForFunction(() => {
      const v = document.querySelector('.kpi.hero .v');
      return v && v.textContent && v.textContent.trim() !== '—';
    }, null, {timeout: 20000});

    if (SCREENSHOT_DIR && (vp.name === 'desktop' || vp.name === 'mobile')) {
      fs.mkdirSync(SCREENSHOT_DIR, {recursive: true});
      await page.screenshot({path: path.join(SCREENSHOT_DIR, `ringkasan-${vp.name}.png`), fullPage: false});
    }

    // Verify realtime follower pie chart + interactive hover/tap tooltip on Ringkasan
    await page.waitForSelector('#pie-fol .donut-arc', {timeout: 20000});
    const folTxt = await page.locator('#pie-fol').textContent();
    if (!/Instagram/i.test(folTxt || '') || !/TikTok/i.test(folTxt || '')) {
      fail(`[${vp.name}] Follower pie missing IG/TikTok labels`);
    } else {
      console.log(`PASS: Realtime follower pie rendered [${vp.name}]`);
    }

    // Test interactive tooltip via hover (desktop) or click/tap (mobile/tablet) on follower donut & daily chart
    const folRow = page.locator('#pie-fol .donut-row').first();
    await folRow.scrollIntoViewIfNeeded();
    if (vp.name === 'desktop') await folRow.hover();
    else await folRow.click();
    await page.waitForSelector('#ctip:not([hidden])', {timeout: 5000});
    const tipBox = await page.locator('#ctip').boundingBox();
    if (!tipBox || tipBox.x < 0 || tipBox.x + tipBox.width > vp.width + 1) {
      fail(`[${vp.name}] Interactive tooltip offside viewport: ${JSON.stringify(tipBox)}`);
    } else {
      console.log(`PASS: Interactive chart tooltip visible & clamped [${vp.name}]`);
    }
    if (SCREENSHOT_DIR && (vp.name === 'desktop' || vp.name === 'mobile')) {
      const card = page.locator('#pie-fol').locator('..');
      await card.screenshot({path: path.join(SCREENSHOT_DIR, `follower-pie-${vp.name}.png`)});
    }

    // Dismiss follower tooltip before testing daily chart bar
    await page.click('header h1');

    // Test interactive daily chart hit bar
    const dailyHit = page.locator('#daily .daily-hit').first();
    if (await dailyHit.count()) {
      await dailyHit.scrollIntoViewIfNeeded();
      if (vp.name === 'desktop') await dailyHit.hover({force: true});
      else await dailyHit.click({force: true});
      const tipVis = await page.locator('#ctip:not([hidden])').isVisible();
      if (!tipVis) fail(`[${vp.name}] Daily chart click did not open tooltip`);
      else console.log(`PASS: Daily chart interactive tooltip works [${vp.name}]`);
    }
    // Dismiss tooltip cleanly
    await page.click('header h1');

    for (const tab of TABS) {
      await page.click(`.tab[data-tab="${tab}"]`);
      await page.waitForSelector(`#p-${tab}:not([hidden])`);

      if (tab === 'komentar') {
        // Test PIN gate: wrong PIN first (desktop only to avoid tripping rate limit across 3 viewports)
        if (vp.name === 'desktop') {
          allowExpected401 = true;
          await page.fill('#pinInput', '000');
          await page.click('#pinSubmit');
          await page.waitForFunction(() => /salah|ditolak/i.test(document.getElementById('pinErr')?.textContent || ''), null, {timeout: 10000});
          allowExpected401 = false;
          console.log('PASS: Wrong PIN rejected on UI');
        }

        // Unlock with valid PIN from .env.local
        await page.fill('#pinInput', adminPin);
        await page.click('#pinSubmit');
        await page.waitForSelector('#comm-app-card:not([hidden])', {timeout: 15000});
        await page.waitForSelector('#c-posts button.cpost', {timeout: 20000});

        // Click post with most comments (TikTok post containing HEIC + WebP comment photos)
        await page.selectOption('#c-sort', 'comments');
        await page.click('#c-posts button.cpost >> nth=0');
        await page.waitForSelector('.comm-thread .citem', {timeout: 20000});
        await page.waitForSelector('#auto-panel #auto-model', {timeout: 10000});
        await page.waitForSelector('#auto-panel #auto-fb1', {timeout: 10000});
        await page.waitForSelector('#auto-panel #auto-fb2', {timeout: 10000});
        await page.waitForSelector('.cat-bar .cat-chip', {timeout: 10000});
        const aiBtnCount = await page.locator('#c-detail button.ai-draft-btn').count();
        const modBtnCount = await page.locator('#c-detail button.mod-comm-btn').count();
        const c2dmChecked = await page.locator('#t-c2dm').isChecked();
        const c2dmSyncDisabled = await page.locator('#c2dm-sync').isDisabled();
        if (aiBtnCount === 0) fail(`[${vp.name}:komentar] Missing Draft AI buttons`);
        else if (modBtnCount === 0) fail(`[${vp.name}:komentar] Missing 1-click moderation (Pin/Hide) buttons`);
        else if (c2dmChecked || !c2dmSyncDisabled) fail(`[${vp.name}:komentar] Comment-to-DM Funnel must be OFF/disabled by default`);
        else console.log(`PASS: Autopilot, ${aiBtnCount} Draft AI, ${modBtnCount} Pin/Hide buttons & Comment-to-DM default OFF verified [${vp.name}]`);

        // Wait for all comment images to finish loading (including HEIC->JPEG conversion via /api/media)
        await page.waitForFunction(() => {
          const imgs = [...document.querySelectorAll('#c-detail img.citem-img')];
          return imgs.length > 0 && imgs.every((img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0);
        }, null, {timeout: 45000});

        const imgStats = await page.evaluate(() => {
          const imgs = [...document.querySelectorAll('img')].filter((i) => {
            const s = getComputedStyle(i);
            return s.display !== 'none' && s.visibility !== 'hidden' && i.getBoundingClientRect().width > 0;
          });
          return imgs.map((i) => ({
            src: i.getAttribute('src')?.slice(0, 60) || '',
            complete: i.complete,
            naturalWidth: i.naturalWidth,
            naturalHeight: i.naturalHeight,
          }));
        });
        const broken = imgStats.filter((x) => !x.complete || x.naturalWidth === 0);
        if (broken.length) {
          fail(`[${vp.name}:komentar] Broken images: ${JSON.stringify(broken)}`);
        } else {
          console.log(`PASS: All ${imgStats.length} visible images rendered cleanly [${vp.name}:komentar]`);
        }

        if (SCREENSHOT_DIR && (vp.name === 'desktop' || vp.name === 'mobile')) {
          // Scroll to @kabut_bercerita comment so screenshot proves image renders
          const kabut = page.locator('.citem', {hasText: 'kabut_bercerita'}).first();
          if (await kabut.count()) {
            await kabut.scrollIntoViewIfNeeded();
            await kabut.screenshot({path: path.join(SCREENSHOT_DIR, `komentar-kabut-${vp.name}.png`)});
          } else {
            await page.screenshot({path: path.join(SCREENSHOT_DIR, `komentar-${vp.name}.png`)});
          }
        }

        await auditGeometry(page, `${vp.name}:${tab}`);

        // Verify leaving Komentar tab automatically re-locks PIN gate
        await page.click('.tab[data-tab="ringkasan"]');
        await page.click('.tab[data-tab="komentar"]');
        const lockedAgain = await page.locator('#comm-lock-card:not([hidden])').isVisible();
        if (!lockedAgain) fail(`[${vp.name}] Komentar tab did NOT re-lock after leaving!`);
        else console.log(`PASS: Komentar auto-relocked on re-entry [${vp.name}]`);
      } else if (tab === 'inbox') {
        await page.waitForSelector('#dm-lock-card:not([hidden])', {timeout: 10000});
        await page.fill('#dmPinInput', adminPin);
        await page.click('#dmPinSubmit');
        await page.waitForSelector('#dm-app-card:not([hidden])', {timeout: 15000});
        await page.waitForFunction(() => {
          const el = document.getElementById('dm-convs');
          return Boolean(el && !el.querySelector('.skel'));
        }, null, {timeout: 20000});
        const convCount = await page.locator('#dm-convs button.dm-conv').count();
        if (convCount > 0) {
          await page.click('#dm-convs button.dm-conv >> nth=0');
          await page.waitForFunction(() => {
            const el = document.getElementById('dm-msgs');
            return Boolean(el && !el.querySelector('.skel'));
          }, null, {timeout: 15000});
        }
        // Verify dark theme & theme switcher contrast (outbound DM bubble + active subtab must NEVER be white-on-white!)
        if (vp.name === 'desktop') {
          await page.selectOption('#theme-sel', 'dark');
          await sleep(80);
          const contrastOk = await page.evaluate(() => {
            const sub = document.getElementById('dm-sub-chat');
            const out = document.querySelector('.dm-msg.out');
            const subStyle = sub ? getComputedStyle(sub) : null;
            const outStyle = out ? getComputedStyle(out) : null;
            const okSub = Boolean(subStyle && subStyle.backgroundColor !== subStyle.color && subStyle.color !== 'rgb(255, 255, 255)');
            const okOut = !outStyle || (outStyle.backgroundColor !== outStyle.color && outStyle.color !== 'rgb(255, 255, 255)');
            return {okSub, okOut, subBg: subStyle?.backgroundColor, subFg: subStyle?.color, outBg: outStyle?.backgroundColor, outFg: outStyle?.color};
          });
          if (!contrastOk.okSub || !contrastOk.okOut) {
            fail(`[desktop:dark-theme] Contrast failure on Inbox DM: ${JSON.stringify(contrastOk)}`);
          } else {
            console.log(`PASS: Dark mode Inbox DM contrast verified (subtab=${contrastOk.subFg} on ${contrastOk.subBg})`);
          }
          if (SCREENSHOT_DIR) {
            await page.screenshot({path: path.join(SCREENSHOT_DIR, `inbox-dm-dark-desktop.png`), fullPage: false});
          }
          for (const th of ['light', 'warm', 'slate', 'auto']) {
            await page.selectOption('#theme-sel', th);
          }
        }
        if (SCREENSHOT_DIR && (vp.name === 'desktop' || vp.name === 'mobile')) {
          await page.screenshot({path: path.join(SCREENSHOT_DIR, `inbox-dm-${vp.name}.png`), fullPage: false});
        }
        await auditGeometry(page, `${vp.name}:inbox-chat`);
        if (vp.name === 'mobile' && convCount > 0) {
          await page.click('#dm-back-btn');
          const backOk = await page.locator('#dm-convs').isVisible();
          if (!backOk) fail('[mobile:inbox] Back button did not return to conversation list');
          else console.log('PASS: Mobile Inbox DM back button returns to chat list');
        }
        // Switch to Mentions sub-view
        await page.click('#dm-sub-mentions');
        await page.waitForSelector('#dm-view-mentions:not([hidden])', {timeout: 5000});
        await page.waitForFunction(() => {
          const el = document.getElementById('mentions-list');
          return Boolean(el && !el.querySelector('.skel'));
        }, null, {timeout: 15000});
        await auditGeometry(page, `${vp.name}:inbox-mentions`);
        console.log(`PASS: Inbox DM (${convCount} convs) + Mentions rendered cleanly [${vp.name}]`);
        // Leave Inbox to public tab & confirm auto-relock
        await page.click('.tab[data-tab="ringkasan"]');
        await page.click('.tab[data-tab="inbox"]');
        const dmLockedAgain = await page.locator('#dm-lock-card:not([hidden])').isVisible();
        if (!dmLockedAgain) fail(`[${vp.name}] Inbox DM did NOT re-lock after leaving!`);
        else console.log(`PASS: Inbox DM auto-relocked on re-entry [${vp.name}]`);
      } else {
        await sleep(160);
        if (tab === 'konten') {
          await page.waitForFunction(() => {
            const q = document.getElementById('q-list');
            const d = document.getElementById('decay-chart');
            return Boolean(q && !q.querySelector('.skel') && d && !d.querySelector('.skel'));
          }, null, {timeout: 20000});
          const qItems = await page.locator('#q-list .qitem').count();
          if (qItems === 0) fail(`[${vp.name}:konten] Realtime queue rendered 0 items`);
          if (SCREENSHOT_DIR && (vp.name === 'desktop' || vp.name === 'mobile')) {
            await page.screenshot({path: path.join(SCREENSHOT_DIR, `konten-viral-queue-${vp.name}.png`), fullPage: false});
          }
          console.log(`PASS: Konten viral curve, content decay & realtime queue (${qItems} items) loaded [${vp.name}]`);
        }
        if (tab === 'rencana' && vp.name === 'desktop') {
          const falseLive = await page.evaluate(() => {
            const bad = [];
            for (const tr of document.querySelectorAll('#plan tbody tr')) {
              const ep = Number(tr.querySelector('td.ep')?.textContent?.trim() || 0);
              const isDone = tr.classList.contains('done');
              if (ep >= 9 && isDone) bad.push(ep);
            }
            return bad;
          });
          if (falseLive.length) {
            fail(`[desktop:rencana] Future episodes falsely marked Tayang: ${falseLive.join(', ')}`);
          } else {
            console.log('PASS: Rencana has zero false Tayang status on Ep 9–60');
          }
        }
        if (tab === 'bank' && vp.name === 'desktop') {
          const guardTxt = await page.locator('#guard').textContent();
          if (!/Semua minggu 3–5 bidang berbeda/.test(guardTxt || '')) {
            fail(`[desktop:bank] Schedule rotation guard warning: ${guardTxt}`);
          } else {
            console.log('PASS: Bank topik rotation guard clean (all weeks 3–5 distinct bidang)');
          }
          const badBank = await page.evaluate(() => {
            const bad = [];
            for (const li of document.querySelectorAll('#weeks li')) {
              const ep = Number(li.querySelector('b')?.textContent?.trim() || 0);
              const txt = li.querySelector('small.m')?.textContent?.trim() || '';
              if (ep >= 9 && /tayang/i.test(txt)) bad.push(ep);
            }
            return bad;
          });
          if (badBank.length) {
            fail(`[desktop:bank] Future episodes falsely marked tayang in Bank topik: ${badBank.join(', ')}`);
          } else {
            console.log('PASS: Bank topik has zero false tayang badges on Ep 9–60');
          }
        }
        await auditGeometry(page, `${vp.name}:${tab}`);
      }
    }

    if (consoleErrs.length) fail(`[${vp.name}] Page errors: ${consoleErrs.join(' | ')}`);
    await ctx.close();
  }

  await browser.close();
} catch (err) {
  fail(err instanceof Error ? err.stack || err.message : String(err));
} finally {
  server.kill('SIGTERM');
}

if (failed) process.exit(1);
console.log('ALL PLAYWRIGHT E2E + UI/UX + IMAGE + SECURITY CHECKS PASSED');
