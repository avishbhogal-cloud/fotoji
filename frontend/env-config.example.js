window.__APP_CONFIG__ = {
  environment: 'staging',
  apiBaseUrl: 'https://api-staging.example.com',
  publicSiteUrl: 'https://staging.example.com',
  analyticsId: '',
  useFirebaseEmulators: false,
  firebase: {
    apiKey: 'PUBLIC_FIREBASE_BROWSER_API_KEY',
    authDomain: 'staging-project.firebaseapp.com',
    projectId: 'staging-project',
    storageBucket: 'staging-project.appspot.com',
    messagingSenderId: 'PUBLIC_SENDER_ID',
    appId: 'PUBLIC_APP_ID'
  },
  markets: {
    za: { code: 'za', country: 'South Africa', currency: 'ZAR', currencySymbol: 'R', locale: 'en-ZA', timeZone: 'Africa/Johannesburg', publicDomain: 'www.fotoji.co.za', paymentGateway: 'payfast' },
    in: { code: 'in', country: 'India', currency: 'INR', currencySymbol: '₹', locale: 'en-IN', timeZone: 'Asia/Kolkata', publicDomain: 'www.fotoji.in', paymentGateway: 'razorpay' }
  }
};
