#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const markets = {
  in: { lang: 'en-IN', country: 'India', domain: 'www.fotoji.in', prices: 'Starter ₹0 · Personal ₹499 · Event ₹799 · Pro ₹1,499', title: 'Fotoji India | Every celebration, together.', description: 'Collect every guest photo and video from your Indian celebration in one private gallery.' },
  za: { lang: 'en-ZA', country: 'South Africa', domain: 'www.fotoji.co.za', prices: 'Starter R0 · Personal R150 · Event R200 · Pro R450', title: 'Fotoji South Africa | Every celebration, together.', description: 'Collect every guest photo and video from your South African celebration in one private gallery.' }
};
const selected = process.argv.slice(2);
const names = selected.length ? selected : Object.keys(markets);
for (const market of names) {
  if (!markets[market]) throw new Error(`Unsupported market: ${market}`);
  const cfg = markets[market];
  const out = path.join(root, 'dist', market);
  fs.mkdirSync(out, { recursive: true });
  for (const entry of fs.readdirSync(path.join(root, 'frontend'), { withFileTypes: true })) {
    if (['index.html', 'index-in.html', 'index-za.html', 'market-template.html', '.firebaserc'].includes(entry.name) || entry.name.endsWith('.before-fotoji')) continue;
    const source = path.join(root, 'frontend', entry.name);
    const target = path.join(out, entry.name);
    fs.cpSync(source, target, { recursive: true, force: true });
  }
  // The market-specific home documents are the authoritative professional
  // homepage implementations. The old minimal template is intentionally not
  // used for commercial builds.
  let html = fs.readFileSync(path.join(root, 'frontend', `home-${market}.html`), 'utf8');
  html = html.replaceAll('href="index.html"', `href="https://${cfg.domain}/"`);
  fs.writeFileSync(path.join(out, 'index.html'), html);
  const pricingPath = path.join(out, 'pricing.html');
  let pricing = fs.readFileSync(pricingPath, 'utf8');
  const currency = market === 'in' ? '₹' : 'R';
  const amounts = market === 'in' ? { personal: 499, event: 799, pro: 1499 } : { personal: 150, event: 200, pro: 450 };
  const quotas = { free: 10, personal: 100, event: 250, pro: 500 };
  for (const [id, amount] of Object.entries(amounts)) pricing = pricing.replace(new RegExp(`(id="price-${id}"[^>]*>)[^<]+`), `$1${currency}${amount} `);
  for (const [id, quota] of Object.entries(quotas)) pricing = pricing.replace(`id="uploads-${id}">Loading allowance…`, `id="uploads-${id}">Up to ${quota} photos`);
  pricing = pricing.replace(/const amounts = \{[^;]+; if \(node\) node\.textContent = `\$\{marketConfig\.currencySymbol\}\$\{amounts\[plan\]\}`;/, 'if (node && !indiaAcceptancePrice) node.firstChild.textContent = node.firstChild.textContent;');
  fs.writeFileSync(pricingPath, pricing);
  fs.writeFileSync(path.join(out, 'market.json'), JSON.stringify({ market, domain: cfg.domain, currency: market === 'in' ? 'INR' : 'ZAR', canonical: `https://${cfg.domain}/` }, null, 2) + '\n');
  console.log(`Built dist/${market}/index.html`);
}
