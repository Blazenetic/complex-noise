import { readFile, readdir } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = path => readFile(new URL(path, root), 'utf8');
const [css, html, modules] = await Promise.all([
  read('css/styles.css'),
  read('index.html'),
  readdir(new URL('js/', root), { recursive: true }),
]);
const sources = await Promise.all(modules.filter(path => path.endsWith('.js')).map(path => read(`js/${path}`)));
const js = sources.join('\n');

// Include literal markup injected by JavaScript along with the static shell.
const markup = (html + '\n' + js).replace(/<!--[\s\S]*?-->/g, '');
const ids = new Set();
const classes = new Set();
const attributes = new Set();
for (const [tag] of markup.matchAll(/<[a-z][\w-]*(?:\s+[^<>]*?)?>/gi)) {
  for (const [, name, doubleQuoted, singleQuoted, bare] of tag.matchAll(/\s+([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    const value = doubleQuoted ?? singleQuoted ?? bare;
    attributes.add(name);
    if (name === 'id' && value) ids.add(value);
    if (name === 'class' && value) value.split(/\s+/).forEach(token => classes.add(token));
  }
}

const literals = new Set(Array.from(js.matchAll(/(['"`])([\w-]+)\1/g), match => match[2]));
for (const [, key] of js.matchAll(/\.dataset\.([\w]+)\b/g)) {
  attributes.add('data-' + key.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase()));
}
for (const [, name] of js.matchAll(/\.(?:set|toggle|remove)Attribute\(['"]([\w-]+)['"]/g)) {
  attributes.add(name);
}

// Walk block boundaries outside strings and comments. Only descend into
// grouping rules used here. Keyframe steps and declaration blocks are skipped.
const groups = ['@media', '@supports', '@layer', '@container'];
const stack = [true];
let start = 0;
let candidates = 0;
let uncertain = 0;
for (const match of css.matchAll(/\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{};]/g)) {
  const [token] = match;
  const end = match.index;
  if (token === '{') {
    const head = css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '));
    const prelude = head.trim();
    const inGroup = stack.at(-1);
    stack.push(inGroup && groups.includes(prelude.split(/[\s(]/, 1)[0]));
    if (inGroup && !prelude.startsWith('@')) {
      const line = css.slice(0, start + head.search(/\S/)).split('\n').length;
      inspect(prelude, line);
    }
  } else if (token === '}') {
    stack.pop();
  }
  if ('{};'.includes(token)) start = end + 1;
}

console.log(`CSS selectors: ${candidates} candidate(s), ${uncertain} uncertain rule(s).`);
process.exitCode = candidates ? 1 : 0;

function inspect(prelude, line) {
  // Mask attribute values before splitting lists or looking for class and ID
  // anchors. State values can change at runtime even when absent from index.html.
  const selector = prelude.replace(/\[([\w-]+)(?:[^\]"']|"[^"]*"|'[^']*')*\]/g, '[$1]');
  if (/[()\\]/.test(selector)) {
    uncertain++;
    console.log(`css/styles.css:${line}: review functional or escaped selector: ${prelude}`);
    return;
  }
  const missing = new Set();
  for (const [, prefix, name] of selector.matchAll(/([.#]|\[)([\w-]+)/g)) {
    const known = prefix === '.' ? classes : prefix === '#' ? ids : attributes;
    if (!known.has(name) && !literals.has(name)) missing.add(prefix + name + (prefix === '[' ? ']' : ''));
  }
  if (missing.size) {
    candidates++;
    console.log(`css/styles.css:${line}: no source reference for ${[...missing].join(', ')}: ${prelude}`);
  }
}
