// What a request tells us about who sent it

const clip = (value, length) =>
  typeof value === 'string' && value ? value.slice(0, length) : undefined;

// Query strings and fragments often carry tokens, so only keep the page
const pageOf = (value) => {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return clip(url.origin + url.pathname, 500);
  } catch (err) {
    return undefined;
  }
};

// Only trust a proxy header when it was configured: anyone can send one.
// The last address is the one our own proxy added.
exports.ip = (request, header) => {
  const forwarded = header && request.headers[header.toLowerCase()];
  const address = forwarded ? forwarded.split(',').pop().trim() : '';
  return address || request.socket.remoteAddress || 'unknown';
};

// Tells visitors apart for the view counter, never stored
exports.fingerprint = (request, user) =>
  [request.clientIp, request.headers['user-agent'] || '', user ? user.id : ''].join('\n');

// Extra details the page itself sends along, all optional and untrusted
const clientDetails = (request) => {
  let sent;
  try {
    sent = JSON.parse(decodeURIComponent(request.headers['x-acrobin-client']));
  } catch (err) {
    return {};
  }
  if (!sent || typeof sent !== 'object') return {};
  return {
    referrer: pageOf(sent.referrer),
    timezone: clip(sent.timezone, 60),
    screen: clip(sent.screen, 30),
    // such as the Discord user who used the bot
    sender: clip(sent.sender, 100),
    languages: clip(sent.languages, 200)
  };
};

exports.origin = (request, user) => {
  const headers = request.headers;
  const client = clientDetails(request);
  return {
    ip: {
      ip: request.clientIp,
      port: request.socket.remotePort,
      forwardedFor: clip(request.forwardedFor, 500)
    },
    who: {
      accountId: user ? user.id : null,
      source: headers['x-acrobin-client'] ? 'website' : 'api',
      userAgent: clip(headers['user-agent'], 500),
      browser: clip(headers['sec-ch-ua'], 300),
      platform: clip(headers['sec-ch-ua-platform'], 60),
      mobile: clip(headers['sec-ch-ua-mobile'], 10),
      language: clip(headers['accept-language'], 200),
      languages: client.languages,
      timezone: client.timezone,
      screen: client.screen,
      sender: client.sender,
      referrer: client.referrer,
      country: clip(headers['cf-ipcountry'], 10)
    }
  };
};
