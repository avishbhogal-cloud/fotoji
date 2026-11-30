(function configureApplication(global) {
  const localDefaults = {
    environment: 'local',
    apiBaseUrl: 'http://localhost:3000',
    publicSiteUrl: 'http://localhost:5000',
    analyticsId: '',
    useFirebaseEmulators: true,
    firebase: {
      apiKey: 'demo-api-key',
      authDomain: 'localhost',
      projectId: 'demo-fotoji',
      storageBucket: 'demo-fotoji.appspot.com',
      messagingSenderId: '000000000000',
      appId: '1:000000000000:web:local'
    }
  };
  const supplied = global.__APP_CONFIG__ || {};
  const config = {
    ...localDefaults,
    ...supplied,
    firebase: { ...localDefaults.firebase, ...(supplied.firebase || {}) },
    markets: {
      za: { code: 'za', country: 'South Africa', currency: 'ZAR', currencySymbol: 'R', locale: 'en-ZA', timeZone: 'Africa/Johannesburg', publicDomain: 'www.fotoji.co.za', paymentGateway: 'payfast' },
      in: { code: 'in', country: 'India', currency: 'INR', currencySymbol: '₹', locale: 'en-IN', timeZone: 'Asia/Kolkata', publicDomain: 'www.fotoji.in', paymentGateway: 'razorpay' },
      ...(supplied.markets || {})
    },
    assets: {
      heroByMarket: {
        za: 'images/markets/za/hero-wedding.png',
        in: 'images/markets/in/hero-wedding.png',
        ...(supplied.assets?.heroByMarket || {})
      },
      ...(supplied.assets || {})
    }
  };
  global.APP_CONFIG = Object.freeze(config);
  const host = String(global.location?.hostname || '').toLowerCase();
  const market = host.endsWith('.fotoji.in') ? 'in' : 'za';
  const marketConfig = config.markets[market];
  if (marketConfig && global.document) {
    const title = global.document.querySelector('title');
    if (title && /Fotoji/i.test(title.textContent)) title.textContent = `${title.textContent.replace(/Fotoji/gi, 'Fotoji')} | ${marketConfig.country}`;
    const description = global.document.querySelector('meta[name="description"]');
    if (description) description.setAttribute('content', `${marketConfig.country} event photo galleries with private guest uploads from Fotoji.`);
    const isStaging = config.environment === 'staging' || config.environment === 'local' || config.environment === 'test';
    let robots = global.document.querySelector('meta[name="robots"]');
    if (!robots) { robots = global.document.createElement('meta'); robots.name = 'robots'; global.document.head.appendChild(robots); }
    robots.content = isStaging ? 'noindex,nofollow' : 'index,follow';
    let canonical = global.document.querySelector('link[rel="canonical"]');
    if (!canonical) { canonical = global.document.createElement('link'); canonical.rel = 'canonical'; global.document.head.appendChild(canonical); }
    canonical.href = `https://${marketConfig.publicDomain}${global.location.pathname}`;
  }
  global.configureFirebaseEmulators = function configureFirebaseEmulators(auth, db) {
    if (!config.useFirebaseEmulators) return;
    if (auth?.useEmulator) auth.useEmulator('http://127.0.0.1:9099');
    if (db?.useEmulator) db.useEmulator('127.0.0.1', 8080);
  };
  if (config.analyticsId && /^G-[A-Z0-9]+$/.test(config.analyticsId)) {
    const script = document.createElement('script');
    script.async = true;
    script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(config.analyticsId)}`;
    document.head.appendChild(script);
    global.dataLayer = global.dataLayer || [];
    global.gtag = function gtag() { global.dataLayer.push(arguments); };
    global.gtag('js', new Date());
    global.gtag('config', config.analyticsId);
  }
})(window);
