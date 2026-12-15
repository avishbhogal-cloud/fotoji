#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const template = fs.readFileSync(path.join(root, 'frontend', 'market-template.html'), 'utf8');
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
  const html = template.replaceAll('{{LANG}}', cfg.lang).replaceAll('{{COUNTRY}}', cfg.country).replaceAll('{{DOMAIN}}', cfg.domain).replaceAll('{{CANONICAL}}', `https://${cfg.domain}/`).replaceAll('{{TITLE}}', cfg.title).replaceAll('{{DESCRIPTION}}', cfg.description).replaceAll('{{PRICES}}', cfg.prices).replaceAll('{{MARKET}}', market);
  fs.writeFileSync(path.join(out, 'index.html'), html);
  fs.writeFileSync(path.join(out, 'market.json'), JSON.stringify({ market, domain: cfg.domain, currency: market === 'in' ? 'INR' : 'ZAR', canonical: `https://${cfg.domain}/` }, null, 2) + '\n');
  console.log(`Built dist/${market}/index.html`);
}
