// Browser regression check for the real dashboard card and its CSS cascade.
// Set PLAYWRIGHT_MODULE to an installed Playwright package when necessary.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(root, 'Daksh.html'), 'utf8');
const card = html.slice(html.indexOf('        <section class="card dashboard-reconciliation-card"'), html.indexOf('        <div class="dashboard-bottom">'));
const styles = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(match => `<link rel="stylesheet" href="${match[1]}">`).join('\n');
const ui = fs.readFileSync(path.join(root, 'ui.js'), 'utf8');
const render = ui.slice(ui.indexOf('  function renderDashboardAnalysis() {'), ui.indexOf('  function renderDashboardReconciliation(data) {'));
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><head>${styles}</head><body class="view-active-dashboard"><section id="dashboard" class="view active daksh-dashboard-v2">${card}<div class="dashboard-bottom"><section class="card">Next row</section></div></section></body></html>`);
    return;
  }
  const file = path.resolve(root, '.' + pathname);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
  res.setHeader('Content-Type', pathname.endsWith('.css') ? 'text/css' : 'application/octet-stream');
  res.end(fs.readFileSync(file));
});

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  try {
    for (const width of [1600, 500]) {
      const page = await browser.newPage({ viewport: { width, height: 1000 } });
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.evaluate((renderSource) => {
        window.$ = selector => document.querySelector(selector);
        window.wholeNumber = value => String(value);
        window.money2 = value => Number(value).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        window.openDashboardReconciliationDrilldown = category => { window.lastCategory = category; };
        window.dashboardAnalysisCategories = [
          { key:'matched', label:'Matched', parts:0, qty:0, value:0 },
          { key:'shortage', label:'Shortage', parts:1, qty:3, value:1234567.89 },
          { key:'excess', label:'Excess', parts:4, qty:34, value:2345678.9 },
          { key:'pending', label:'Pending', parts:8, qty:27, value:3456789.01 }
        ];
        window.dashboardAnalysisMode = 'quantity';
        window.renderDashboardAnalysis = new Function(`${renderSource}; return renderDashboardAnalysis;`)();
        document.querySelector('#dashboardAnalysisQuantity').onclick = () => { window.dashboardAnalysisMode = 'quantity'; window.renderDashboardAnalysis(); };
        document.querySelector('#dashboardAnalysisValue').onclick = () => { window.dashboardAnalysisMode = 'value'; window.renderDashboardAnalysis(); };
        window.renderDashboardAnalysis();
      }, render);
      for (const zoom of [1, 1.25]) {
        // CSS zoom changes layout viewport and coordinates like browser page zoom;
        // browser UI zoom is unavailable to headless Chromium.
        await page.evaluate(value => { document.documentElement.style.zoom = String(value); }, zoom);
        for (const mode of ['quantity', 'value']) {
          await page.locator(mode === 'quantity' ? '#dashboardAnalysisQuantity' : '#dashboardAnalysisValue').click();
          const metrics = await page.evaluate(() => {
            const card = document.querySelector('.dashboard-reconciliation-card');
            const content = document.querySelector('.dashboard-reconciliation-content');
            const bars = document.querySelector('.dashboard-reconciliation-bars');
            const summary = document.querySelector('.dashboard-reconciliation-summary');
            const next = document.querySelector('.dashboard-bottom');
            const rect = element => { const r = element.getBoundingClientRect(); return { top:r.top, bottom:r.bottom, left:r.left, right:r.right }; };
            return { card:rect(card), content:rect(content), bars:rect(bars), summary:rect(summary), next:rect(next),
              items:[...document.querySelectorAll('.dashboard-analysis-category strong, .dashboard-analysis-category b, .dashboard-analysis-summary-row')].map(rect),
              count:document.querySelectorAll('.dashboard-analysis-summary-row').length,
              padding:parseFloat(getComputedStyle(card).paddingBottom), border:getComputedStyle(card).borderTopColor };
          });
          assert.equal(metrics.count, 4);
          assert.equal(metrics.padding, 16);
          assert.equal(metrics.border, 'rgb(250, 38, 51)');
          assert.ok(metrics.items.every(item => item.bottom <= metrics.card.bottom - 16 * zoom + 0.5), JSON.stringify({ width, zoom, mode, metrics }));
          assert.ok(metrics.next.top >= metrics.card.bottom - 0.5, 'next dashboard row overlaps card');
          if (width === 500) assert.ok(metrics.summary.top >= metrics.bars.bottom - 0.5, 'summary must stack below chart');
          else assert.ok(Math.abs(metrics.summary.top - metrics.bars.top) < 1, 'columns must align at the top');
          await page.locator('.dashboard-analysis-category.is-pending').click();
          assert.equal(await page.evaluate(() => window.lastCategory), 'pending');
          console.log(`${width}px, ${Math.round(zoom * 100)}% simulated zoom, ${mode}: passed`);
        }
      }
      await page.close();
    }
  } finally { await browser.close(); server.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; server.close(); });
