/* global $, hljs, window, document */

///// represents a single document

var haste_document = function(app) {
  this.locked = false;
  this.app = app;
};

// Escapes HTML tag characters
haste_document.prototype.htmlEscape = function(s) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/>/g, '&gt;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;');
};

// Highlight text as the given language, or find out what it is
haste_document.prototype.highlight = function(data, lang) {
  if (lang === 'txt') {
    return { value: this.htmlEscape(data), language: lang };
  }
  if (lang === 'log' || (!lang && haste.log.detect(data))) {
    return { value: haste.log.highlight(data, this.htmlEscape), language: 'log' };
  }
  if (lang) {
    try {
      return hljs.highlight(lang, data);
    } catch (err) { /* unknown language, fall back on auto */ }
  }
  return hljs.highlightAuto(data);
};

// Get this document from the server and lock it here
haste_document.prototype.load = function(key, callback) {
  var _this = this;
  $.ajax(_this.app.baseUrl + 'documents/' + key, {
    type: 'get',
    dataType: 'json',
    success: function(res) {
      _this.locked = true;
      _this.key = key;
      callback(res);
    },
    error: function(res) {
      callback(null, res.status);
    }
  });
};

// Details the server records with a new bin
haste_document.prototype.client = function() {
  var timezone = '';
  try {
    timezone = window.Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch (e) { /* old browser */ }
  return encodeURIComponent(JSON.stringify({
    // never the query string, it may hold tokens
    referrer: document.referrer.split(/[?#]/)[0].slice(0, 500),
    timezone: timezone,
    screen: window.screen.width + 'x' + window.screen.height + '@' + (window.devicePixelRatio || 1),
    languages: (window.navigator.languages || []).join(',').slice(0, 200)
  }));
};

// Save this document to the server and lock it here. With a key, it changes
// the bin that is already there.
haste_document.prototype.save = function(bin, callback) {
  if (this.locked || this.saving) {
    return false;
  }
  this.saving = true;
  var _this = this;
  this.app.send(this.key ? 'put' : 'post', this.key ? 'bins/' + this.key : 'bins', bin, function(err, res) {
    _this.saving = false;
    if (!err) {
      _this.locked = true;
      _this.key = res.key;
    }
    callback(err, res);
  }, { 'X-Acrobin-Client': this.client() });
};

///// represents the paste application

var haste = function(appName, options) {
  this.appName = appName;
  this.$textarea = $('#input');
  this.$box = $('#box');
  this.$code = $('#box code');
  this.$linenos = $('#linenos');
  this.options = options;
  this.configureShortcuts();
  this.configureButtons();
  this.configureEditor();
  this.configureLines();
  this.configureDialogs();
  this.configureAccount();
  this.baseUrl = options.baseUrl || '/';
};

// Send JSON, and pass the answer or what went wrong to the callback
haste.prototype.send = function(type, route, data, callback, headers) {
  $.ajax(this.baseUrl + route, {
    type: type,
    data: data ? JSON.stringify(data) : undefined,
    dataType: 'json',
    contentType: 'application/json',
    headers: headers || {},
    success: function(res) { callback(null, res); },
    error: function(res) {
      var err;
      try { err = $.parseJSON(res.responseText); } catch (e) { /* not from AcroBin */ }
      callback(err && err.message ? err : { message: 'Something went wrong!' });
    }
  });
};

///// server logs, such as those of Minecraft

haste.log = {
  time: /^\s*\[?(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d+)?Z?\]?/,
  level: /\b(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|SEVERE)\b/,
  classes: {
    TRACE: 'debug', DEBUG: 'debug', INFO: 'info', WARN: 'warn', WARNING: 'warn',
    ERROR: 'error', FATAL: 'error', SEVERE: 'error'
  }
};

// The time and level a log line starts with, if it does
haste.log.parse = function(line) {
  var time = this.time.exec(line);
  var level = time && this.level.exec(line.slice(0, 120));
  return level && { time: time[0], level: level[1], at: level.index };
};

// A log is a text in which many lines start with a time and a level
haste.log.detect = function(text) {
  var lines = text.slice(0, 40000).split('\n').slice(0, 200);
  var total = 0;
  var matches = 0;
  for (var i = 0; i < lines.length; i++) {
    if (!/\S/.test(lines[i])) { continue; }
    total++;
    if (this.parse(lines[i])) { matches++; }
  }
  return matches >= 2 && matches / total >= 0.2;
};

haste.log.highlight = function(text, escape) {
  var _this = this;
  var last = 'info';
  var span = function(cls, value) {
    return '<span class="log-' + cls + '">' + escape(value) + '</span>';
  };
  return text.split('\n').map(function(line) {
    var found = _this.parse(line);
    // Stack traces belong to the line above them
    if (!found) { return line ? span(last, line) : ''; }
    last = _this.classes[found.level];
    var end = found.at + found.level.length;
    // [12:00:00 INFO]: the time ends before the level
    var start = Math.min(found.time.length, found.at);
    return span('time', line.slice(0, start)) +
      escape(line.slice(start, found.at)) +
      '<span class="log-level log-' + last + '">' + found.level + '</span>' +
      (last === 'info' ? escape(line.slice(end)) : span(last, line.slice(end)));
  }).join('\n');
};

///// things people don't mean to share

// The first group of each pattern is kept, everything after it is hidden
haste.secrets = [
  { name: 'private key', find: /()-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
  { name: 'Discord webhook', find: /(discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)\d+\/[\w-]+/g },
  { name: 'Discord token', find: /()\b[MNO][\w-]{23,27}\.[\w-]{6}\.[\w-]{27,}/g },
  { name: 'GitHub token', find: /()\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,})/g },
  { name: 'API key', find: /()\b(?:AKIA[A-Z0-9]{16}|AIza[\w-]{35}|xox[abprs]-[\w-]{10,}|[sr]k_live_\w{16,}|sk-[\w-]{20,})/g },
  { name: 'access token', find: /()\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]+/g },
  { name: 'login in a link', find: /(\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s:\/@]*:)[^\s\/@]+(?=@)/gi },
  // PASSWORD=..., password: ..., "api_key": "..."
  { name: 'password or secret', find: /((?:^|[\s,{])["']?[\w.-]{0,60}(?:password|passwd|secret|token|api[_-]?key)["']?[ \t]*[:=][ \t]*["'])[^"'\s]{6,}(?=["'])/gi },
  { name: 'password or secret', find: /(^[ \t]*[\w.-]{0,60}(?:password|passwd|secret|token|api[_-]?key)[ \t]*[:=][ \t]*)[^\s"'(){}\[\];,]{6,}(?=[ \t]*\r?$)/gim }
];

haste.addresses = [
  { name: 'IP address', find: /(^|[^\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\.?\d)/g, skip: function(ip) {
    var parts = ip.split('.');
    // not an address, or one that only works on a local network
    return parts.some(function(part) { return part > 255; }) ||
      /^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01])|255)\./.test(ip);
  } },
  { name: 'IP address', find: /()\b(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){2,6}(?::[0-9a-f]{1,4}){1,5})\b/gi }
];

// Returns what was found, and the text without it
haste.findSecrets = function(text) {
  var counts = {};
  // Outside of logs, most things that look like an address are versions
  var rules = haste.secrets.concat(haste.log.detect(text) ? haste.addresses : []);
  rules.forEach(function(rule) {
    text = text.replace(rule.find, function(match, kept) {
      var value = match.slice(kept.length);
      if (rule.skip && rule.skip(value)) { return match; }
      counts[rule.name] = (counts[rule.name] || 0) + 1;
      return kept + '[hidden]';
    });
  });
  var names = Object.keys(counts);
  return names.length ? { counts: counts, names: names, text: text } : null;
};

// Set the page title - include the appName
haste.prototype.setTitle = function(ext) {
  var title = ext ? this.appName + ' - ' + ext : this.appName;
  document.title = title;
};

// Show a message box
haste.prototype.showMessage = function(msg, cls) {
  var msgBox = $('<li>').addClass(cls || 'info').text(msg);
  var $messages = $('#messages').prepend(msgBox);
  if ($messages[0].showPopover) {
    // Open it again to get above a dialog that was opened later
    if ($messages[0].matches(':popover-open')) { $messages[0].hidePopover(); }
    $messages[0].showPopover();
  }
  setTimeout(function() {
    msgBox.slideUp('fast', function() { $(this).remove(); });
  }, 3000);
};

// Whether the license of the user has a feature
haste.prototype.can = function(feature) {
  return !!this.license && this.license.features.indexOf(feature) !== -1;
};

// Show the actions that can be used right now
haste.prototype.updateActions = function() {
  var info = this.info;
  if (!this.doc || this.doc.loading || this.path === 'bins') { return; }
  if (!this.doc.locked) {
    this.configureKey(this.editing ? ['copy', 'cancel', 'save'] :
      this.license ? ['copy', 'settings', 'save'] : ['copy', 'save']);
    this.showFiles();
    return;
  }
  var actions = this.files ? ['copy', 'duplicate'] : [];
  if (!this.gone) {
    actions.push('link');
    if (!info || !info.burn) { actions.push('raw'); }
    if (info && !info.burn) { actions.push('comments'); }
    if (info && info.isOwner && this.license) {
      actions.push('settings');
      if (this.can('edit')) { actions.push('edit'); }
    }
  }
  this.configureKey(actions);
  var count = info && info.comments;
  $('#actions .comments span').text('Comments' + (count ? ' (' + count + ')' : ''));
};

// Show only the actions that apply to the current state
haste.prototype.configureKey = function(enable) {
  $('#actions .function').each(function() {
    var $this = $(this);
    var enabled = enable.some(function(name) { return $this.hasClass(name); });
    $this.prop('hidden', !enabled);
  });
};

// Show the language, line count and character count
haste.prototype.updateInfo = function(label, text) {
  var plural = function(count, noun) {
    return count.toLocaleString('en-US') + ' ' + noun + (count === 1 ? '' : 's');
  };
  var lineCount = text.split('\n').length;
  $('#language').prop('hidden', false).text(label);
  $('#counts').text(plural(lineCount, 'line') + ' \u00b7 ' + plural(text.length, 'char'));
  this.addLineNumbers(lineCount);
};

// "5 minutes ago", or the date when it's further away. The short form is "5m".
haste.prototype.formatTime = function(time, short) {
  var seconds = (Date.now() - time) / 1000;
  var future = seconds < 0;
  var units = [['day', 86400], ['hour', 3600], ['minute', 60]];
  seconds = Math.abs(seconds);
  if (seconds > 60 * 86400) {
    return new Date(time).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  }
  for (var i = 0; i < units.length; i++) {
    var count = (future ? Math.round : Math.floor)(seconds / units[i][1]);
    if (count >= 1) {
      if (short) { return count + units[i][0].charAt(0); }
      var text = count + ' ' + units[i][0] + (count === 1 ? '' : 's');
      return future ? 'in ' + text : text + ' ago';
    }
  }
  if (short) { return 'now'; }
  return future ? 'in a moment' : 'just now';
};

haste.icons = {
  created: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 7v5l3 2',
  edited: 'M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z',
  views: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  expires: 'M6 2h12M6 22h12M7 2v4l5 6 5-6V2M7 22v-4l5-6 5 6v4',
  'public': 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM2 12h20M12 2c3 3 4 6.5 4 10s-1 7-4 10c-3-3-4-6.5-4-10s1-7 4-10z',
  'private': 'M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2zM7 11V7a5 5 0 0 1 10 0v4'
};

// Show who made the bin and what is known about it, as icons that explain
// themselves when they are pointed at, tapped, or read aloud
haste.prototype.showInfo = function(name, info) {
  var _this = this;
  var $facts = $('#facts').empty();
  var add = function(icon, value, tip) {
    var $fact = $('<span class="fact" role="img" tabindex="0"><svg viewBox="0 0 24 24"><path/></svg><b></b></span>')
      .attr({ 'data-tip': tip, 'aria-label': tip });
    $fact.find('path').attr('d', haste.icons[icon]);
    $fact.find('b').text(value);
    $('<li>').append($fact).appendTo($facts);
  };
  var addTime = function(icon, label, time) {
    add(icon, _this.formatTime(time, true),
      label + ' ' + _this.formatTime(time) + ' (' + new Date(time).toLocaleString('en-US') + ')');
  };
  $('#name').text(name).attr('title', name);
  var owner = info.owner;
  $('#owner').text(owner ? owner.name : 'Guest')
    .attr('title', owner && owner.username ? '@' + owner.username : null);
  this.showAvatar($('#avatar'), owner);
  var access = info.locked ? 'Locked: only you can open this bin, because the license has ended' :
    info.access === 'private' ? 'Private: only the owner and invited people can open this bin' :
      'Public: anyone with the link can open this bin' + (owner && !info.burn ? ', and search engines may show it' : '');
  $('#access').toggleClass('locked', !!info.locked).attr({ 'data-tip': access, 'aria-label': access })
    .find('path').attr('d', haste.icons[info.locked || info.access === 'private' ? 'private' : 'public']);
  if (info.createdAt) {
    addTime('created', 'Created', info.createdAt);
    if (info.updatedAt !== info.createdAt) { addTime('edited', 'Last edited', info.updatedAt); }
    add('views', info.views.toLocaleString('en-US'), 'Views: each visitor counts once a day');
  }
  if (this.gone) { add('expires', 'deleted', 'This bin was deleted when you opened it'); }
  else if (info.burn) { add('expires', 'once', 'Deleted after someone else opens it once'); }
  else if (info.expiresAt) { addTime('expires', 'Expires', info.expiresAt); }
  else if (!info.createdAt && !this.can('permanent')) { add('expires', '30d', 'Kept for 30 days after you save it'); }
};

// The picture of a user, or the icon in the page when there is none
haste.prototype.showAvatar = function($avatar, user) {
  $avatar.find('img').remove();
  $avatar.find('svg').show();
  if (!user || !user.image) { return; }
  var $image = $('<img alt="">').bind('error', function() {
    $image.remove();
    $avatar.find('svg').show();
  });
  $avatar.find('svg').hide();
  $image.attr('src', user.image).appendTo($avatar);
};

///// the account

haste.prototype.configureAccount = function() {
  var _this = this;
  $('#account .logout').click(function() { _this.logOut(); });
  // Close a menu when something else is clicked, or with Escape
  $(document).click(function(evt) {
    $('.dropdown').not($(evt.target).closest('.dropdown')).prop('open', false);
  }).keydown(function(evt) {
    if (evt.keyCode === 27) {
      $('.dropdown[open]').prop('open', false).find('summary').focus();
    }
  });
};

// Ask the server who is logged in
haste.prototype.loadUser = function() {
  var _this = this;
  $.ajax(this.baseUrl + 'account/me', {
    dataType: 'json',
    success: function(res) {
      _this.setUser(res.user, res.enabled, res.license);
    }
  });
};

// license is null for guests, and when there are no premium features at all
haste.prototype.setUser = function(user, enabled, license) {
  this.user = user;
  this.license = license || null;
  $('#nav .login').prop('hidden', !!user || !enabled);
  $('#nav .mybins').prop('hidden', !enabled);
  $('#account').prop('hidden', !user).prop('open', false);
  if (user) {
    $('#account summary').attr('aria-label', 'Account: ' + user.name).find('span').text(user.name);
    $('#account p').text('@' + user.username);
    this.showAvatar($('#account .avatar'), user);
  }
  if (this.doc && !this.doc.locked && !this.doc.saving && !this.editing) { this.showNewInfo(); }
  this.updateActions();
  this.showLicense();
};

// Leave to log in, and come back to the given page with the text still there
haste.prototype.logIn = function(page) {
  try {
    if (this.doc && !this.doc.locked && !this.editing && this.$textarea.val()) {
      window.sessionStorage.setItem('draft', this.$textarea.val());
    }
  } catch (e) { /* too large, or storage is off */ }
  window.location.href = this.baseUrl + 'login?return=' + encodeURIComponent('/' + (page || ''));
};

haste.prototype.restoreDraft = function() {
  var draft;
  try {
    draft = window.sessionStorage.getItem('draft');
    window.sessionStorage.removeItem('draft');
  } catch (e) { /* storage is off */ }
  if (draft) {
    this.$textarea.val(draft);
    this.updateInfo('Editing', draft);
  }
};

haste.prototype.logOut = function() {
  var _this = this;
  $.ajax(this.baseUrl + 'logout', {
    type: 'post',
    complete: function(res) {
      if (res.status !== 200 && res.status !== 401) {
        _this.showMessage('Could not log out, please try again', 'error');
        return;
      }
      _this.setUser(null, true);
      if (_this.path === 'bins') { _this.newDocument(); }
      _this.showMessage('You are logged out');
    }
  });
};

///// the list of someone's own bins

haste.prototype.showPage = function(name) {
  $('#paste').prop('hidden', name !== 'paste');
  $('#mybins').prop('hidden', name !== 'mybins');
  $('#site').prop('hidden', name !== 'site');
};

// A page about the site itself, which the server put into the document
haste.prototype.showSite = function() {
  var $site = $('#site');
  this.path = $site.attr('data-page');
  this.doc = new haste_document(this);
  this.doc.locked = true; // nothing to save or duplicate here
  this.files = null;
  this.info = null;
  this.setTitle($site.attr('data-title'));
  this.showPage('site');
};

haste.prototype.showBins = function() {
  var _this = this;
  this.path = 'bins';
  this.doc = new haste_document(this);
  this.doc.locked = true; // nothing to save or duplicate here
  this.setTitle('My Bins');
  this.showPage('mybins');
  var $list = $('#mybins ul').empty();
  this.showLicense();
  var $status = $('#mybins .count').text('Loading...');
  $.ajax(this.baseUrl + 'account/bins', {
    dataType: 'json',
    success: function(res) {
      if (_this.path !== 'bins') { return; }
      _this.countBins(res.bins.length);
      $list.append(res.bins.map(function(bin) { return _this.binRow(bin)[0]; }));
    },
    error: function(res) {
      if (_this.path !== 'bins') { return; }
      if (res.status === 401) {
        _this.logIn('bins');
        return;
      }
      $status.text('Could not load your bins, please refresh the page');
    }
  });
};

haste.prototype.countBins = function(count) {
  $('#mybins .count').text(count ?
    count + (count === 1 ? ' bin' : ' bins') :
    'Nothing here yet. Bins you save while logged in will show up here.');
};

// What the license means for the bins of the user
haste.prototype.showLicense = function() {
  $('#mybins .license').text(this.licenseText());
};

haste.prototype.licenseText = function() {
  var license = this.license;
  if (!license) { return ''; }
  var until = license.until && new Date(license.until).toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short' });
  if (license.status === 'active') {
    return 'AcroBin Premium is active' + (until ? ' until ' + until : '') + '. Your bins are kept.';
  }
  if (license.status === 'suspended') {
    return 'AcroBin Premium is suspended because you left our Discord server. Join again' +
      (until ? ' before ' + until : '') + ' to keep it.';
  }
  return 'Free bins are kept for 30 days. AcroBin Premium keeps them, and adds names, custom links, ' +
    'editing, private bins, and more.';
};

haste.prototype.binRow = function(bin) {
  var _this = this;
  var url = this.baseUrl + bin.key;
  var facts = [
    'Created ' + this.formatTime(bin.createdAt),
    bin.burn ? 'Opens once' : bin.expiresAt ? 'Expires ' + this.formatTime(bin.expiresAt) : 'Never expires',
    bin.views.toLocaleString('en-US') + (bin.views === 1 ? ' view' : ' views'),
    bin.length.toLocaleString('en-US') + (bin.length === 1 ? ' char' : ' chars')
  ];
  if (bin.files > 1) { facts.push(bin.files + ' files'); }
  if (bin.name !== bin.key) { facts.unshift('/' + bin.key); }
  var button = function(text, action) {
    return $('<button type="button" class="clay-small-btn">').text(text)
      .attr('aria-label', text + ' ' + bin.key).click(action);
  };
  var $row = $('<li>');
  return $row.append(
    $('<div>').append(
      $('<a>').attr('href', url).text(bin.name),
      bin.access === 'private' ? $('<span class="clay-pill">').text(bin.locked ? 'Locked' : 'Private') : '',
      $('<p>').text(facts.join(' \u00b7 '))
    ),
    button('Copy Link', function() { _this.copy(url, 'Link copied!'); }),
    button('Delete', function() { _this.removeBin(bin.key, $row); }).addClass('danger')
  );
};

haste.prototype.removeBin = function(key, $row) {
  var _this = this;
  var dialog = $('#remove')[0];
  $(dialog).find('b').text(key);
  $(dialog).find('.cancel').unbind('click').click(function() { dialog.close(); });
  $(dialog).find('.confirm').unbind('click').click(function() {
    dialog.close();
    $.ajax(_this.baseUrl + 'documents/' + key, {
      type: 'delete',
      complete: function(res) {
        if (res.status !== 200 && res.status !== 404) {
          _this.showMessage('Could not delete this bin', 'error');
          return;
        }
        $row.remove();
        _this.countBins($('#mybins li').length);
        _this.showMessage('Bin deleted');
      }
    });
  });
  dialog.showModal();
};

// Click a line number to link to that line, shift-click for a range
haste.prototype.configureLines = function() {
  var _this = this;
  this.$linenos.click(function(evt) {
    if (!_this.doc.locked) { return; }
    var top = evt.pageY - $(this).offset().top + this.scrollTop - parseFloat($(this).css('padding-top'));
    var line = Math.min(Math.max(Math.floor(top / _this.lineHeight()) + 1, 1), _this.lineCount);
    var current = _this.selectedLines();
    var prefix = _this.file ? '#f' + (_this.file + 1) + '-' : '#';
    var hash = prefix + 'L' + line;
    if (evt.shiftKey && current && current[0] !== line) {
      hash = prefix + 'L' + Math.min(current[0], line) + '-L' + Math.max(current[0], line);
    }
    else if (current && current[0] === line && current[1] === line) {
      hash = _this.file ? '#f' + (_this.file + 1) : '';
    }
    window.history.replaceState(null, '', window.location.pathname + hash);
    _this.markLines();
  });
};

haste.prototype.lineHeight = function() {
  return parseFloat(this.$linenos.css('line-height'));
};

// The file named in the address, like #f2 or #f2-L10. Counts from 0.
haste.prototype.selectedFile = function() {
  var match = /^#f(\d+)/.exec(window.location.hash);
  return Math.min(Math.max(match ? match[1] - 1 : 0, 0), this.files.length - 1);
};

// The first and last line named in the address, like #L10-L20
haste.prototype.selectedLines = function() {
  var match = /^#(?:f\d+-)?L(\d+)(?:-L?(\d+))?$/.exec(window.location.hash);
  if (!match) { return null; }
  var first = Math.min(Math.max(+match[1], 1), this.lineCount);
  var last = Math.min(Math.max(+(match[2] || match[1]), 1), this.lineCount);
  return [Math.min(first, last), Math.max(first, last)];
};

haste.prototype.markLines = function(scroll) {
  var lines = this.selectedLines();
  var $mark = $('#mark').prop('hidden', !lines);
  if (!lines) { return; }
  var height = this.lineHeight();
  var top = (lines[0] - 1) * height;
  $mark.css({
    top: top + parseFloat(this.$box.css('padding-top')),
    height: (lines[1] - lines[0] + 1) * height,
    width: 0
  }).css('width', this.$box[0].scrollWidth);
  if (scroll) {
    this.$box.scrollTop(top - this.$box.height() / 3);
    this.$linenos.scrollTop(this.$box.scrollTop());
  }
};

// Keep the info bar and line numbers in step with the editor
haste.prototype.configureEditor = function() {
  var _this = this;
  this.$textarea.on('input', function() {
    _this.updateInfo('Editing', this.value);
  });
  this.$textarea.add(this.$box).on('scroll', function() {
    _this.$linenos.scrollTop(this.scrollTop);
  });
};

///// showing a bin

// Switch to the read-only view of a saved document
haste.prototype.showDocument = function(ret, lang) {
  this.showPage('paste');
  this.files = ret.files;
  this.info = ret.info;
  this.lang = lang;
  this.editing = false;
  this.gone = false;
  this.path = this.currentPath();
  this.setTitle(ret.info.name);
  this.$textarea.val('').prop('hidden', true);
  this.showInfo(ret.info.name, ret.info);
  $('#reveal').prop('hidden', !!ret.files);
  $('#editor').prop('hidden', !ret.files);
  if (ret.files) {
    this.$box.prop('hidden', false);
    this.showFile(this.selectedFile());
    this.$box.focus();
  }
  else {
    $('#files').prop('hidden', true);
    $('#language, #counts').text('');
    $('#language').prop('hidden', true);
  }
  this.updateActions();
};

// Show one of the files, or put it into the editor
haste.prototype.showFile = function(index) {
  this.file = index;
  var file = this.files[index];
  if (this.doc.locked) {
    var ext = /\.(\w+)$/.exec(file.name);
    var high = this.doc.highlight(file.data, this.files.length === 1 && this.lang ||
      (ext ? this.lookupTypeByExtension(ext[1].toLowerCase()) || 'txt' : undefined));
    this.$code.html(high.value);
    this.$box.scrollTop(0).scrollLeft(0);
    this.updateInfo(!high.language || high.language === 'txt' ? 'Plain text' : high.language, file.data);
    this.markLines(true);
  }
  else {
    this.$textarea.val(file.data).scrollTop(0);
    this.updateInfo('Editing', file.data);
  }
  this.$linenos.scrollTop(this.doc.locked ? this.$box.scrollTop() : 0);
  this.showFiles();
};

// The row with the files. The name of the open one can be changed.
haste.prototype.showFiles = function() {
  var _this = this;
  var canChange = !this.doc.locked && this.can('multi_file');
  var many = this.files && (this.files.length > 1 || this.files[0].name);
  var $files = $('#files').empty().prop('hidden', !many && !canChange);
  if (!this.files) { return; }
  var label = function(index) { return _this.files[index].name || 'File ' + (index + 1); };
  this.files.forEach(function(file, index) {
    var isCurrent = index === _this.file;
    if (isCurrent && canChange) {
      var $tab = $('<span class="tab current">').append(
        $('<input type="text" maxlength="100" spellcheck="false" autocapitalize="off" aria-label="File name">')
          .attr('placeholder', label(index)).val(file.name)
          .on('input', function() { file.name = this.value; }));
      if (_this.files.length > 1) {
        $('<button type="button">').text('\u00d7').attr('aria-label', 'Remove ' + label(index)).click(function() {
          _this.keepText();
          if (file.data && !window.confirm('Remove ' + label(index) + ' and its text?')) { return; }
          _this.files.splice(index, 1);
          _this.showFile(Math.max(index - 1, 0));
        }).appendTo($tab);
      }
      $files.append($tab);
      return;
    }
    $('<button type="button">').text(label(index)).toggleClass('current', isCurrent)
      .attr('aria-pressed', isCurrent ? 'true' : 'false')
      .click(function() {
        if (_this.doc.locked) {
          window.history.replaceState(null, '', window.location.pathname + (index ? '#f' + (index + 1) : ''));
        }
        _this.keepText();
        _this.showFile(index);
      }).appendTo($files);
  });
  if (canChange && this.files.length < 20) {
    $('<button type="button">').text('+ Add File').click(function() {
      _this.keepText();
      _this.files.push({ name: '', data: '' });
      _this.showFile(_this.files.length - 1);
      $('#files input').focus();
    }).appendTo($files);
  }
};

// The editor only holds one file, so remember its text
haste.prototype.keepText = function() {
  if (!this.doc.locked) { this.files[this.file].data = this.$textarea.val(); }
};

// Open a bin that is deleted by opening it
haste.prototype.revealDocument = function() {
  var _this = this;
  var $button = $('#reveal button').prop('disabled', true);
  this.send('post', 'bins/' + this.doc.key + '/reveal', {}, function(err, res) {
    $button.prop('disabled', false);
    if (err) {
      _this.showMessage('This bin was already opened, or could not be loaded', 'error');
      return;
    }
    _this.showDocument(res);
    _this.gone = true;
    _this.showInfo(res.info.name, res.info);
    _this.updateActions();
  });
};

// Change a saved bin
haste.prototype.editDocument = function() {
  var file = this.file;
  this.editing = true;
  this.doc.locked = false;
  this.$box.prop('hidden', true);
  this.$textarea.prop('hidden', false);
  this.showFile(file);
  this.updateActions();
  this.$textarea.focus();
};

// The last part of the address: a key, with or without an extension
haste.prototype.currentPath = function() {
  return window.location.pathname.split('/').pop();
};

// Show what the address asks for
haste.prototype.route = function() {
  var path = this.currentPath();
  if (!path) {
    this.newDocument(true);
  }
  else if (path === 'bins') {
    this.showBins();
  }
  else if (path === $('#site').attr('data-page')) {
    this.showSite();
  }
  else if (path === this.path) {
    // only the lines or the file changed
    if (this.doc.locked && this.files) { this.showFile(this.selectedFile()); }
  }
  else {
    this.loadDocument(path);
  }
};

// Copy text to the clipboard
haste.prototype.copy = function(text, message) {
  var _this = this;
  var done = function(ok) {
    _this.showMessage(ok ? message : 'Could not copy to clipboard', ok ? 'info' : 'error');
  };
  // navigator.clipboard only exists on https and localhost
  var fallback = function() {
    var focused = document.activeElement;
    var $temp = $('<textarea readonly>').css({ position: 'fixed', top: 0, left: '-9999px' });
    var ok = false;
    $temp.val(text).appendTo(document.body).select();
    try { ok = document.execCommand('copy'); } catch (e) { /* reported below */ }
    $temp.remove();
    if (focused) { focused.focus(); }
    done(ok);
  };
  if (window.navigator.clipboard) {
    window.navigator.clipboard.writeText(text).then(function() { done(true); }, fallback);
  }
  else {
    fallback();
  }
};

// Remove the current document (if there is one)
// and set up for a new one
haste.prototype.newDocument = function(hideHistory) {
  this.showPage('paste');
  this.$box.prop('hidden', true);
  this.doc = new haste_document(this);
  if (!hideHistory) {
    window.history.pushState(null, this.appName, this.baseUrl);
  }
  this.setTitle();
  this.path = '';
  this.info = null;
  this.editing = false;
  this.gone = false;
  this.settings = { name: '', url: '', access: 'public', burn: false };
  $('#reveal').prop('hidden', true);
  $('#editor').prop('hidden', false);
  this.files = [{ name: '', data: '' }];
  this.showFile(0);
  this.$textarea.prop('hidden', false).focus();
  this.showNewInfo();
  this.updateActions();
};

haste.prototype.showNewInfo = function() {
  this.showInfo(this.settings.name || 'New bin', {
    access: this.settings.access, burn: this.settings.burn, owner: this.user
  });
};

// Map of common extensions
// Note: this list does not need to include anything that IS its extension,
// due to the behavior of lookupTypeByExtension and lookupExtensionByType
// Note: optimized for lookupTypeByExtension
haste.extensionMap = {
  rb: 'ruby', py: 'python', pl: 'perl', php: 'php', scala: 'scala', go: 'go',
  xml: 'xml', html: 'xml', htm: 'xml', css: 'css', js: 'javascript', vbs: 'vbscript',
  lua: 'lua', pas: 'delphi', java: 'java', cpp: 'cpp', cc: 'cpp', m: 'objectivec',
  vala: 'vala', sql: 'sql', sm: 'smalltalk', lisp: 'lisp', ini: 'ini',
  diff: 'diff', bash: 'bash', sh: 'bash', log: 'log', tex: 'tex', erl: 'erlang', hs: 'haskell',
  md: 'markdown', txt: '', coffee: 'coffee', swift: 'swift'
};

// Look up the extension preferred for a type
// If not found, return the type itself - which we'll place as the extension
haste.prototype.lookupExtensionByType = function(type) {
  for (var key in haste.extensionMap) {
    if (haste.extensionMap[key] === type) return key;
  }
  return type;
};

// Look up the type for a given extension
// If not found, return the extension - which we'll attempt to use as the type
haste.prototype.lookupTypeByExtension = function(ext) {
  return haste.extensionMap[ext] || ext;
};

// Add line numbers to the document
// For the specified number of lines
haste.prototype.addLineNumbers = function(lineCount) {
  if (lineCount === this.lineCount) { return; }
  this.lineCount = lineCount;
  var numbers = [];
  for (var i = 1; i <= lineCount; i++) {
    numbers.push(i);
  }
  this.$linenos.text(numbers.join('\n'));
};

// Load a document and show it
haste.prototype.loadDocument = function(key) {
  // Split the key up
  var parts = key.split('.', 2);
  // Ask for what we want
  var _this = this;
  var doc = new haste_document(this);
  doc.locked = true; // nothing to save until it is here
  doc.loading = true;
  _this.doc = doc;
  doc.load(parts[0], function(ret, status) {
    doc.loading = false;
    if (_this.doc !== doc) { return; } // something else was opened in the meantime
    if (ret) {
      _this.showDocument(ret, _this.lookupTypeByExtension(parts[1]));
    }
    else {
      _this.newDocument();
      _this.showMessage(status === 404 ?
        'This bin does not exist, has expired, or is private' : 'Could not load this bin', 'error');
    }
  });
};

// Duplicate the current document - only if locked
haste.prototype.duplicateDocument = function() {
  if (!this.doc.locked || !this.files) { return; }
  var file = this.file;
  var files = this.files.map(function(old) { return { name: old.name, data: old.data }; });
  if (!this.can('multi_file')) {
    files = [{ name: '', data: files[file].data }];
    file = 0;
  }
  this.newDocument();
  this.files = files;
  this.showFile(file);
};

// Save the current document, after a warning if it seems to hold secrets
haste.prototype.lockDocument = function() {
  var _this = this;
  var dialog = $('#secrets')[0];
  this.keepText();
  if (dialog.open || !this.files.some(function(file) { return /\S/.test(file.data); })) { return; }
  var counts = {};
  var clean = this.files.map(function(file) {
    var found = haste.findSecrets(file.data);
    if (!found) { return file; }
    found.names.forEach(function(name) { counts[name] = (counts[name] || 0) + found.counts[name]; });
    return { name: file.name, data: found.text };
  });
  var names = Object.keys(counts);
  if (!names.length || !dialog.showModal) {
    this.saveDocument();
    return;
  }
  $(dialog).find('ul').empty().append(names.map(function(name) {
    return $('<li>').text(name + ' \u00d7 ' + counts[name])[0];
  }));
  var choose = function(selector, action) {
    $(dialog).find(selector).unbind('click').click(function() {
      dialog.close();
      action();
    });
  };
  choose('.hide', function() {
    _this.files = clean;
    _this.showFile(_this.file);
    _this.saveDocument();
  });
  choose('.keep', function() { _this.saveDocument(); });
  choose('.cancel', function() { _this.$textarea.focus(); });
  dialog.showModal();
};

// Lock the current document
haste.prototype.saveDocument = function() {
  var _this = this;
  var doc = this.doc;
  var files = this.files;
  var bin = this.editing ? { files: files, base: this.info.updatedAt } : {
    files: files, name: this.settings.name, url: this.settings.url,
    access: this.settings.access, burn: this.settings.burn
  };
  this.doc.save(bin, function(err, ret) {
    if (_this.doc !== doc) { return; }
    if (err) {
      _this.showMessage(err.message, 'error');
      return;
    }
    ret.files = files;
    if (_this.editing) {
      _this.showDocument(ret, _this.lang);
      _this.showMessage('Changes saved');
      return;
    }
    var path = _this.baseUrl + ret.key;
    if (files.length === 1 && !files[0].name) {
      var language = doc.highlight(files[0].data).language;
      if (language) { path += '.' + _this.lookupExtensionByType(language); }
    }
    window.history.pushState(null, _this.appName + '-' + ret.key, path);
    _this.showDocument(ret, _this.lookupTypeByExtension(path.slice(_this.baseUrl.length).split('.')[1]));
    if (_this.user && !ret.info.owner) {
      _this.setUser(null, true);
      _this.showMessage('You were logged out, so this was saved as a guest', 'error');
    }
  });
};

///// dialogs

haste.prototype.configureDialogs = function() {
  var _this = this;
  $('#reveal button').click(function() { _this.revealDocument(); });
  $('#settings .cancel, #comments .cancel').click(function() { $(this).closest('dialog')[0].close(); });
  $('#settings .confirm').click(function() { _this.saveSettings(); });
  $('#settings form').first().submit(function(evt) {
    evt.preventDefault();
    _this.saveSettings();
  });
  $('#settings .invites').submit(function(evt) {
    evt.preventDefault();
    var $input = $(this).find('input');
    if (!$.trim($input.val())) { return; }
    _this.changeInvites('post', '', { who: $input.val() }, function() { $input.val(''); });
  });
  $('#comments form').submit(function(evt) {
    evt.preventDefault();
    var $input = $(this).find('textarea');
    if (!$.trim($input.val())) { return; }
    _this.changeComments('post', '', { text: $input.val() }, function() { $input.val(''); });
  });
  $('#comments .login').click(function() { _this.logIn(_this.path); });
};

// Before saving, the settings are kept here. Afterwards they are changed on
// the server.
haste.prototype.showSettings = function() {
  var _this = this;
  var info = this.doc.locked ? this.info : null;
  var now = info ? { name: info.customName, url: info.key, access: info.access, burn: info.burn } : this.settings;
  var $dialog = $('#settings');
  // Turning something off never needs a license
  var set = function(selector, feature, isOn) {
    return $dialog.find(selector).prop('disabled', !_this.can(feature) && !isOn);
  };
  set('.name', 'custom_name', !!now.name).val(now.name);
  set('.key', 'custom_url', false).val(now.url);
  set('.private', 'private', now.access === 'private').prop('checked', now.access === 'private');
  set('.burn', 'burn_after_read', now.burn).prop('checked', now.burn);
  $dialog.find('.url i').text(window.location.host + '/');
  $dialog.find('.old-link').prop('hidden', !info);
  $dialog.find('.confirm').text(info ? 'Save' : 'Done');
  $dialog.find('.premium').prop('hidden', this.license.status === 'active').text(
    this.license.status === 'suspended' ? this.licenseText() : 'These settings need AcroBin Premium.');
  this.showInvites();
  if (!$dialog[0].open) { $dialog[0].showModal(); }
};

haste.prototype.saveSettings = function() {
  var _this = this;
  var $dialog = $('#settings');
  var wanted = {
    name: $.trim($dialog.find('.name').val()),
    url: $.trim($dialog.find('.key').val()).toLowerCase(),
    access: $dialog.find('.private').prop('checked') ? 'private' : 'public',
    burn: $dialog.find('.burn').prop('checked')
  };
  if (!this.doc.locked) {
    this.settings = wanted;
    this.showNewInfo();
    $dialog[0].close();
    return;
  }
  var wasPrivate = this.info.access === 'private';
  this.send('put', 'bins/' + this.doc.key, wanted, function(err, res) {
    if (err) {
      _this.showMessage(err.message, 'error');
      return;
    }
    if (res.key !== _this.doc.key) {
      _this.doc.key = res.key;
      window.history.replaceState(null, '', _this.baseUrl + res.key + window.location.hash);
      _this.path = _this.currentPath();
    }
    _this.setInfo(res.info);
    _this.showMessage('Settings saved');
    // Stay open to invite people to a bin that just became private
    if (res.info.access === 'private' && !wasPrivate) { _this.showSettings(); }
    else { $dialog[0].close(); }
  });
};

haste.prototype.setInfo = function(info) {
  this.info = info;
  this.setTitle(info.name);
  this.showInfo(info.name, info);
  this.updateActions();
};

haste.prototype.showInvites = function() {
  var _this = this;
  var info = this.doc.locked ? this.info : null;
  $('#settings .invites').prop('hidden', !info || info.access !== 'private');
  if (!info) { return; }
  $('#settings .add').prop('hidden', !this.can('private'));
  $('#settings .invites ul').empty().append((info.invites || []).map(function(invite) {
    return $('<li>').append(
      $('<span>').text(invite.label),
      $('<button type="button" class="danger nav-btn">').text('Remove')
        .attr('aria-label', 'Remove ' + invite.label)
        .click(function() { _this.changeInvites('delete', '/' + invite.id); })
    )[0];
  }));
};

haste.prototype.changeInvites = function(type, route, data, done) {
  var _this = this;
  this.send(type, 'bins/' + this.doc.key + '/invites' + route, data, function(err, res) {
    if (err) {
      _this.showMessage(err.message, 'error');
      return;
    }
    if (done) { done(); }
    _this.setInfo(res.info);
    _this.showInvites();
  });
};

haste.prototype.showComments = function() {
  $('#comments ul').empty();
  $('#comments > p').prop('hidden', false).text('Loading...');
  $('#comments form').prop('hidden', !this.user);
  $('#comments .login').prop('hidden', !!this.user || $('#nav .login').prop('hidden'));
  if (!$('#comments')[0].open) { $('#comments')[0].showModal(); }
  this.changeComments('get', '');
};

haste.prototype.changeComments = function(type, route, data, done) {
  var _this = this;
  var key = this.doc.key;
  this.send(type, 'bins/' + key + '/comments' + route, data, function(err, res) {
    if (key !== _this.doc.key) { return; }
    if (err) {
      $('#comments > p').text('Could not load the comments');
      _this.showMessage(err.message, 'error');
      return;
    }
    if (done) { done(); }
    _this.info.comments = res.comments.length;
    _this.updateActions();
    $('#comments > p').prop('hidden', !!res.comments.length).text('No comments yet.');
    $('#comments ul').empty().append(res.comments.map(function(comment) {
      return _this.commentRow(comment)[0];
    }));
  });
};

haste.prototype.commentRow = function(comment) {
  var _this = this;
  var $avatar = $('<i class="avatar">').append($('#avatar svg').clone().show());
  this.showAvatar($avatar, comment.author);
  var $row = $('<li>').append($avatar, $('<div>').append(
    $('<b>').text(comment.author.name).attr('title', comment.author.username ? '@' + comment.author.username : null),
    $('<small>').text(' ' + this.formatTime(comment.createdAt)),
    $('<p>').text(comment.text)
  ));
  if (comment.canDelete) {
    $('<button type="button" class="danger nav-btn">').text('Delete')
      .attr('aria-label', 'Delete the comment of ' + comment.author.name)
      .click(function() { _this.changeComments('delete', '/' + comment.id); }).appendTo($row);
  }
  return $row;
};

haste.prototype.configureButtons = function() {
  var _this = this;
  this.buttons = [
    {
      $where: $('#actions .save'),
      shortcut: function(evt) {
        return evt.ctrlKey && (evt.keyCode === 83);
      },
      action: function() {
        if (!_this.doc.locked) {
          _this.lockDocument();
        }
      }
    },
    {
      $where: $('#nav .new'),
      shortcut: function(evt) {
        return evt.ctrlKey && evt.keyCode === 78;
      },
      action: function() {
        _this.newDocument(!_this.currentPath());
      }
    },
    {
      $where: $('#actions .duplicate'),
      shortcut: function(evt) {
        return _this.doc.key && evt.ctrlKey && evt.keyCode === 68;
      },
      action: function() {
        _this.duplicateDocument();
      }
    },
    {
      $where: $('#actions .raw'),
      shortcut: function(evt) {
        return _this.doc.key && evt.ctrlKey && evt.shiftKey && evt.keyCode === 82;
      },
      action: function() {
        window.location.href = _this.baseUrl + 'raw/' + _this.doc.key + (_this.file ? '/' + (_this.file + 1) : '');
      }
    },
    {
      $where: $('#actions .link'),
      action: function() {
        _this.copy(window.location.href, 'Link copied!');
      }
    },
    {
      $where: $('#actions .copy'),
      action: function() {
        _this.keepText();
        var text = _this.files[_this.file].data;
        if (text) {
          _this.copy(text, 'Text copied!');
        }
      }
    },
    {
      $where: $('#actions .comments'),
      action: function() { _this.showComments(); }
    },
    {
      $where: $('#actions .settings'),
      action: function() { _this.showSettings(); }
    },
    {
      $where: $('#actions .edit'),
      action: function() { _this.editDocument(); }
    },
    {
      $where: $('#actions .cancel'),
      action: function() { _this.loadDocument(_this.path); }
    },
    {
      $where: $('#nav .login'),
      action: function() {
        _this.logIn(_this.path);
      }
    },
    {
      $where: $('#nav .mybins'),
      action: function() {
        if (!_this.user) {
          _this.logIn('bins');
        }
        else if (_this.path !== 'bins') {
          window.history.pushState(null, '', _this.baseUrl + 'bins');
          _this.showBins();
        }
      }
    }
  ];
  for (var i = 0; i < this.buttons.length; i++) {
    this.configureButton(this.buttons[i]);
  }
};

haste.prototype.configureButton = function(options) {
  options.$where.click(function(evt) {
    evt.preventDefault();
    options.action();
  });
};

// Configure keyboard shortcuts for the textarea
haste.prototype.configureShortcuts = function() {
  var _this = this;
  $(document.body).keydown(function(evt) {
    var button;
    for (var i = 0 ; i < _this.buttons.length; i++) {
      button = _this.buttons[i];
      if (button.shortcut && button.shortcut(evt)) {
        evt.preventDefault();
        if (button.$where.is(':visible')) { button.action(); }
        return;
      }
    }
  });
};

///// Tab behavior in the textarea - 2 spaces per tab
$(function() {

  $('#input').keydown(function(evt) {
    if (evt.keyCode === 9) {
      evt.preventDefault();
      var myValue = '  ';
      // http://stackoverflow.com/questions/946534/insert-text-into-textarea-with-jquery
      // For browsers like Internet Explorer
      if (document.selection) {
        this.focus();
        var sel = document.selection.createRange();
        sel.text = myValue;
        this.focus();
      }
      // Mozilla and Webkit
      else if (this.selectionStart || this.selectionStart == '0') {
        var startPos = this.selectionStart;
        var endPos = this.selectionEnd;
        var scrollTop = this.scrollTop;
        this.value = this.value.substring(0, startPos) + myValue +
          this.value.substring(endPos,this.value.length);
        this.focus();
        this.selectionStart = startPos + myValue.length;
        this.selectionEnd = startPos + myValue.length;
        this.scrollTop = scrollTop;
      }
      else {
        this.value += myValue;
        this.focus();
      }
    }
  });

});

///// Start
$(function() {
  var baseUrl = window.location.origin + window.location.pathname.replace(/[^\/]*$/, '');
  var app = new haste('AcroBin', { baseUrl: baseUrl });
  var failed = /[?&]login=(\w+)/.exec(window.location.search);
  $(window).bind('popstate', function() { app.route(); });
  app.route();
  if (app.path === '') { app.restoreDraft(); }
  app.loadUser();
  if (failed) {
    window.history.replaceState(null, '', baseUrl);
    app.showMessage(failed[1] === 'unavailable' ?
      'Logging in is not available' : 'Could not log in, please try again', 'error');
  }
});
