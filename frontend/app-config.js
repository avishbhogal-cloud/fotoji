(function configureApplication(global) {
  const localDefaults = {
    environment: 'local',
    apiBaseUrl: 'http://localhost:3000',
    publicSiteUrl: 'http://localhost:5000',
    analyticsId: '',
    metaPixelId: '',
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
    const setMeta = (property, content) => {
      let node = global.document.querySelector(`meta[property="${property}"]`);
      if (!node) { node = global.document.createElement('meta'); node.setAttribute('property', property); global.document.head.appendChild(node); }
      node.setAttribute('content', content);
    };
    setMeta('og:title', `${marketConfig.country} event photo galleries | Fotoji`);
    setMeta('og:description', `Collect every guest photo and video in one private ${marketConfig.country} event gallery.`);
    setMeta('og:url', canonical.href);
    setMeta('og:type', 'website');
    setMeta('og:site_name', 'Fotoji');
    let structured = global.document.getElementById('fotoji-market-schema');
    if (!structured) { structured = global.document.createElement('script'); structured.id = 'fotoji-market-schema'; structured.type = 'application/ld+json'; global.document.head.appendChild(structured); }
    structured.textContent = JSON.stringify({ '@context': 'https://schema.org', '@type': 'WebSite', name: 'Fotoji', url: canonical.href, inLanguage: marketConfig.locale, areaServed: marketConfig.country });
  }
  global.configureFirebaseEmulators = function configureFirebaseEmulators(auth, db) {
    if (!config.useFirebaseEmulators) return;
    if (auth?.useEmulator) auth.useEmulator('http://127.0.0.1:9099');
    if (db?.useEmulator) db.useEmulator('127.0.0.1', 8080);
  };
  const analyticsConsent = () => global.localStorage?.getItem('fotoji-analytics-consent') === 'granted';
  global.setAnalyticsConsent = function setAnalyticsConsent(granted) {
    global.localStorage?.setItem('fotoji-analytics-consent', granted ? 'granted' : 'denied');
    if (granted) global.loadFotojiAnalytics?.();
  };
  global.trackFotojiConversion = function trackFotojiConversion(eventName, params = {}) {
    if (analyticsConsent() && typeof global.gtag === 'function') global.gtag('event', eventName, params);
  };
  global.loadFotojiAnalytics = function loadFotojiAnalytics() {
    if (global.__fotojiAnalyticsLoaded || !config.analyticsId || !/^G-[A-Z0-9]+$/.test(config.analyticsId) || !analyticsConsent()) return;
    global.__fotojiAnalyticsLoaded = true;
    const script = document.createElement('script');
    script.async = true;
    script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(config.analyticsId)}`;
    document.head.appendChild(script);
    global.dataLayer = global.dataLayer || [];
    global.gtag = function gtag() { global.dataLayer.push(arguments); };
    global.gtag('js', new Date());
    global.gtag('config', config.analyticsId);
  };
  global.loadFotojiAnalytics();
  if (global.document && !analyticsConsent() && !global.document.getElementById('fotoji-consent-banner')) {
    const banner = global.document.createElement('aside');
    banner.id = 'fotoji-consent-banner';
    banner.setAttribute('role', 'dialog');
    banner.innerHTML = '<span>We use optional analytics to improve Fotoji. You can accept or decline.</span><button type="button" data-consent="accept">Accept</button><button type="button" data-consent="decline">Decline</button>';
    banner.style.cssText = 'position:fixed;left:1rem;right:1rem;bottom:1rem;z-index:10000;padding:1rem;background:#172033;color:#fff;border-radius:12px;display:flex;gap:.75rem;align-items:center;justify-content:center;flex-wrap:wrap;font:14px system-ui';
    banner.querySelector('[data-consent="accept"]').onclick = () => { global.setAnalyticsConsent(true); banner.remove(); };
    banner.querySelector('[data-consent="decline"]').onclick = () => { global.setAnalyticsConsent(false); banner.remove(); };
    global.document.body.appendChild(banner);
  }
})(window);
