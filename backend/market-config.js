const MARKET_CONFIG = Object.freeze({
  za: Object.freeze({
    code: 'za', country: 'South Africa', currency: 'ZAR', currencySymbol: 'R',
    locale: 'en-ZA', timeZone: 'Africa/Johannesburg', publicDomain: 'www.fotoji.co.za',
    supportEmail: 'support@fotoji.co.za', paymentGateway: 'payfast',
    legalPath: '/terms-and-conditions.html'
  }),
  in: Object.freeze({
    code: 'in', country: 'India', currency: 'INR', currencySymbol: '₹',
    locale: 'en-IN', timeZone: 'Asia/Kolkata', publicDomain: 'www.fotoji.in',
    supportEmail: 'support@fotoji.in', paymentGateway: 'razorpay',
    legalPath: '/terms-and-conditions.html'
  })
});

const MARKET_HOSTS = Object.freeze({
  'www.fotoji.co.za': 'za', 'fotoji.co.za': 'za',
  'www.fotoji.in': 'in', 'fotoji.in': 'in',
  'fotoji-za.web.app': 'za', 'fotoji-staging.web.app': 'in'
});

function marketForHost(host) {
  return MARKET_HOSTS[String(host || '').trim().toLowerCase()] || null;
}

function resolveMarket({ configured, host } = {}) {
  const explicit = String(configured || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(MARKET_CONFIG, explicit)) return explicit;
  return marketForHost(host);
}

function publicMarketConfig(market) {
  const config = MARKET_CONFIG[market];
  if (!config) return null;
  return { ...config };
}

module.exports = { MARKET_CONFIG, MARKET_HOSTS, marketForHost, resolveMarket, publicMarketConfig };
