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
    firebase: { ...localDefaults.firebase, ...(supplied.firebase || {}) }
  };
  global.APP_CONFIG = Object.freeze(config);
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
