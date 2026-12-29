const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

const TITLES = {
  about: 'About',
  privacy: 'Privacy Policy',
  terms: 'Terms of Service',
  developer: 'Developer'
};

const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const replace = (html, from, to) => {
  if (!html.includes(from)) throw new Error('static/index.html no longer contains ' + from);
  return html.replace(from, () => to);
};

// The pages about the site itself. They are index.html with their own text in
// front of the hidden editor, so the navbar works everywhere and exists once.
const render = (index, name) => {
  const title = TITLES[name];
  const editor = '<main id="paste" class="clay-card"';
  let html = replace(index, '<title>AcroBin</title>', '<title>AcroBin - ' + title + '</title>');
  html = replace(html, 'href="' + name + '"', 'href="' + name + '" aria-current="page"');
  return replace(html, editor,
    '<main id="site" class="clay-card" data-page="' + name + '" data-title="' + title + '" tabindex="0">\n' +
    '<article>\n' + read('pages/' + name + '.html') + '</article>\n</main>\n\n' + editor + ' hidden');
};

module.exports = () => {
  const index = read('static/index.html');
  return new Map(Object.keys(TITLES).map((name) => [name, render(index, name)]));
};
