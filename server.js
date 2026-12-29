var http = require('http');
var fs = require('fs');

var uglify = require('uglify-js');
var winston = require('winston');
var connect = require('connect');
var route = require('connect-route');
var connect_st = require('st');
var connect_rate_limit = require('connect-ratelimit');

var DocumentHandler = require('./lib/document_handler');
var AccountHandler = require('./lib/account_handler');
var Accounts = require('./lib/accounts');
var Bins = require('./lib/bins');
var handle = require('./lib/handle');
var Licenses = require('./lib/licenses');
var Vault = require('./lib/vault');
var visitor = require('./lib/visitor');

// Keys and other secrets live in .env, never in config.js
if (fs.existsSync('.env')) {
  process.loadEnvFile('.env');
}

// Load the configuration and set some defaults
const configPath = process.argv.length <= 2 ? 'config.js' : process.argv[2];
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
config.port = process.env.PORT || config.port || 7777;
config.host = process.env.HOST || config.host || 'localhost';

// Set up the logger
if (config.logging) {
  try {
    winston.remove(winston.transports.Console);
  } catch(e) {
    /* was not present */
  }

  var detail, type;
  for (var i = 0; i < config.logging.length; i++) {
    detail = config.logging[i];
    type = detail.type;
    delete detail.type;
    winston.add(winston.transports[type], detail);
  }
}

// Compress the static javascript assets
if (config.recompressStaticAssets) {
  // The MIT license asks to keep this notice, which the minifier would remove
  var notice = '/* Based on haste-server, copyright (c) 2011-2012 John Crepezzi, MIT License: ' +
    'https://github.com/seejohnrun/haste-server */\n';
  var list = fs.readdirSync('./static');
  for (var j = 0; j < list.length; j++) {
    var item = list[j];
    if ((item.indexOf('.js') === item.length - 3) && (item.indexOf('.min.js') === -1)) {
      var dest = item.substring(0, item.length - 3) + '.min' + item.substring(item.length - 3);
      var orig_code = fs.readFileSync('./static/' + item, 'utf8');

      fs.writeFileSync('./static/' + dest, notice + uglify.minify(orig_code).code, 'utf8');
      winston.info('compressed ' + item + ' into ' + dest);
    }
  }
}

// The pages about the site itself
var pages = require('./lib/pages')();

// Pick up a key generator
var pwOptions = config.keyGenerator || {};
pwOptions.type = pwOptions.type || 'random';
var gen = require('./lib/key_generators/' + pwOptions.type);
var keyGenerator = new gen(pwOptions);

// Set up where bins are kept. Free ones are files, those of people with a
// license go to MariaDB when it is configured.
if (!config.storage) {
  config.storage = {};
}
config.storage.type = config.storage.type || 'encrypted';
if (config.storage.type !== 'encrypted') {
  throw new Error('The storage type "' + config.storage.type + '" can not store AcroBin bins');
}
var dataPath = config.storage.path || './data';
var ipRetention = (config.storage.ipRetentionDays || 30) * 24 * 60 * 60 * 1000;
var vault = Vault.fromEnv();

var FileStore = require('./lib/document_stores/encrypted');
var files = new FileStore({ path: dataPath, ipRetention: ipRetention }, vault);

var database = null;
if (process.env.DB_HOST) {
  var MariaStore = require('./lib/document_stores/mariadb');
  database = new MariaStore({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_DATABASE,
    ipRetention: ipRetention
  }, vault);
  database.prepare().then(function() {
    winston.info('connected to MariaDB');
  }, function(err) {
    winston.error('MariaDB is not available', { error: err.code || err.message });
  });
} else {
  winston.warn('there are no premium features without MariaDB, see .env.example');
}

// Log in with Acro Network, when it is configured
var accounts = new Accounts({
  siteUrl: process.env.ACROBIN_URL,
  apiUrl: process.env.ACRO_API_URL,
  apiKey: process.env.ACRO_API_KEY,
  path: dataPath + '/sessions'
}, vault);
if (!accounts.enabled) {
  winston.warn('logging in is disabled, see .env.example');
}
var licenses = new Licenses(accounts);

var bins = new Bins({
  files: files,
  database: database,
  licenses: licenses,
  accounts: accounts,
  vault: vault,
  keyGenerator: keyGenerator,
  keyLength: config.keyLength,
  maxLength: config.maxLength,
  retentionDays: config.storage.retentionDays,
  reserved: Array.from(pages.keys())
});

// Repeat a job, and never let a failure stop the server
var repeat = function(name, minutes, job) {
  var run = function() {
    job().catch(function(err) {
      winston.error(name + ' failed', { error: err.message });
    }).then(function() {
      setTimeout(run, minutes * 60 * 1000);
    });
  };
  run();
};
repeat('purge', 60, function() {
  return Promise.all([bins.purge(), accounts.purge()]);
});
repeat('license check', 5, function() {
  return bins.sync();
});

// Configure the handlers
var accountHandler = new AccountHandler({ accounts: accounts });
var documentHandler = new DocumentHandler({
  bins: bins,
  accounts: accounts,
  licenses: licenses,
  maxLength: config.maxLength
});

var app = connect();

// Send visitors of old addresses to the current one
var oldHosts = (process.env.REDIRECT_HOSTS || '').split(',').map(function(host) {
  return host.trim().toLowerCase();
}).filter(Boolean);
if (oldHosts.length && process.env.ACROBIN_URL) {
  var newOrigin = new URL(process.env.ACROBIN_URL).origin;
  app.use(function(request, response, next) {
    var host = (request.headers.host || '').split(':')[0].toLowerCase();
    if (oldHosts.indexOf(host) === -1) {
      return next();
    }
    // 308 repeats a POST at the new address
    response.writeHead(308, { location: newOrigin + request.url });
    response.end();
  });
}

// The page only runs its own scripts, and links never leak to other sites
var contentSecurityPolicy = [
  'default-src \'none\'',
  'script-src \'self\' https://ajax.googleapis.com/ajax/libs/jquery/',
  'style-src \'self\' \'unsafe-inline\' https://fonts.googleapis.com',
  'font-src https://fonts.gstatic.com',
  'img-src \'self\' https://cdn.discordapp.com https://github.com https://avatars.githubusercontent.com',
  'connect-src \'self\'',
  'base-uri \'none\'',
  'form-action \'none\'',
  'frame-ancestors \'none\''
].join('; ');

app.use(function(request, response, next) {
  response.setHeader('content-security-policy', contentSecurityPolicy);
  response.setHeader('referrer-policy', 'no-referrer');
  response.setHeader('x-content-type-options', 'nosniff');

  // The rate limiter believes any x-forwarded-for, so hand it the real address
  request.clientIp = visitor.ip(request, process.env.CLIENT_IP_HEADER);
  request.forwardedFor = request.headers['x-forwarded-for'];
  request.headers['x-forwarded-for'] = request.clientIp;
  next();
});

// Rate limit all requests
if (config.rateLimits) {
  config.rateLimits.end = true;
  app.use(connect_rate_limit(config.rateLimits));
}

// first look at API calls
app.use(route(function(router) {
  // bins, also as plain text for the console
  router.post('/documents', handle(documentHandler, 'handlePost'));
  router.get('/documents/:id', handle(documentHandler, 'handleGet'));
  router.head('/documents/:id', handle(documentHandler, 'handleGet'));
  router.delete('/documents/:id', handle(documentHandler, 'handleDelete'));

  // get raw documents - support getting with extension
  router.get('/raw/:id', handle(documentHandler, 'handleRawGet'));
  router.head('/raw/:id', handle(documentHandler, 'handleRawGet'));
  router.get('/raw/:id/:file', handle(documentHandler, 'handleRawGet'));
  router.head('/raw/:id/:file', handle(documentHandler, 'handleRawGet'));

  // what the website can do with them
  router.post('/bins', handle(documentHandler, 'handleCreate'));
  router.put('/bins/:id', handle(documentHandler, 'handleUpdate'));
  router.post('/bins/:id/reveal', handle(documentHandler, 'handleReveal'));
  router.post('/bins/:id/invites', handle(documentHandler, 'handleInvite'));
  router.delete('/bins/:id/invites/:invite', handle(documentHandler, 'handleUninvite'));
  router.get('/bins/:id/comments', handle(documentHandler, 'handleComments'));
  router.post('/bins/:id/comments', handle(documentHandler, 'handleAddComment'));
  router.delete('/bins/:id/comments/:comment', handle(documentHandler, 'handleRemoveComment'));

  // pages about the site itself, which used to be Markdown files
  pages.forEach(function(html, name) {
    var show = function(request, response) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=600' });
      response.end(html); // Node leaves the text out for HEAD
    };
    router.get('/' + name, show);
    router.head('/' + name, show);
    router.get('/' + name + '.md', function(request, response) {
      response.writeHead(301, { location: '/' + name });
      response.end();
    });
  });

  // the account
  router.get('/login', handle(accountHandler, 'handleLogin'));
  router.get('/login/callback', handle(accountHandler, 'handleCallback'));
  router.post('/logout', handle(accountHandler, 'handleLogout'));
  router.get('/account/me', handle(documentHandler, 'handleMe'));
  router.get('/account/bins', handle(documentHandler, 'handleBins'));
}));

// Otherwise, try to match static files
app.use(connect_st({
  path: __dirname + '/static',
  content: { maxAge: config.staticMaxAge },
  passthrough: true,
  index: false
}));

// Then we can loop back - and everything else should be a token,
// so route it back to /
app.use(route(function(router) {
  router.get('/:id', function(request, response, next) {
    request.sturl = '/';
    documentHandler.isIndexable(request.params.id).catch(function() {
      return false;
    }).then(function(indexable) {
      if (!indexable) {
        response.setHeader('x-robots-tag', 'noindex');
      }
      next();
    });
  });
}));

// And match index
app.use(connect_st({
  path: __dirname + '/static',
  content: { maxAge: config.staticMaxAge },
  index: 'index.html'
}));

http.createServer(app).listen(config.port, config.host);

winston.info('listening on ' + config.host + ':' + config.port);
