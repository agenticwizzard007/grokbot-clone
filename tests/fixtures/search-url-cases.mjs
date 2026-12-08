// One matrix drives RESULT rendering, both provider reply formats and string-result collection.
export const sourceUrls = [
  ['comma path', 'https://example.test/a,b/report'],
  ['apostrophe path', "https://en.wikipedia.org/wiki/Ender's_Game"],
  ['comma query', 'https://example.test/search?q=blue,bottle&zoom=17'],
  ['apostrophe query', "https://example.test/search?q=O'Reilly&lang=en"],
  ['map coordinates', 'https://www.google.com/maps/place/Blue+Bottle/@37.7763,-122.4232,17z'],
  ['asterisk path', 'https://example.test/a*b/report'],
  ['underscore path', 'https://example.test/a_b/report'],
  ['asterisk query', 'https://example.test/search?q=cat*dog&lang=en'],
  ['balanced parentheses', 'https://en.wikipedia.org/wiki/Mercury_(planet)'],
  ['nested parentheses', 'https://example.test/a_(b_(c))'],
  ['balanced brackets', 'https://example.test/search?filter[ids]=1,2'],
  ['balanced braces', 'https://example.test/a{b}/page'],
  ['fragment and utm query', 'https://example.test/page?utm_source=chat&utm_campaign=launch#section'],
  ['percent encoding', 'https://example.test/Ender%27s%20Game?q=a%2Cb%2Fc&name=%E2%9C%93'],
  ['unicode path', 'https://example.test/café/中文?q=été'],
  ['unicode host', 'https://例え.テスト/資料'],
  ['IPv6 host', 'https://[2001:db8::1]/a,b'],
  ['default port', 'https://EXAMPLE.test:443/report'],
  ['very long URL', `https://example.test/${'segment/'.repeat(1100)}report?q=a,b`],
];
const wrappers = [
  ['bare', url => url],
  ['JSON', url => JSON.stringify({ url })],
  ['Markdown', url => `[Reference](${url})`],
  ['URL label', url => `[${url}](${url})`, 2],
  ['angle autolink', url => `<${url}>`],
  ['HTML href', url => `<a href="${url}">Reference</a>`],
  ['parentheses', url => `(${url})`],
  ['single quotes', url => `'${url}'`],
  ['bold', url => `**${url}**`],
  ['strikethrough', url => `~~${url}~~`],
];
export const searchUrlCases = sourceUrls.flatMap(([name, url]) => wrappers.map(([wrapper, wrap, count = 1]) => ({
  name: `${name} in ${wrapper}`, text: wrap(url), urls: Array(count).fill(url),
})));
const plain = 'https://a.b/c';
for (const suffix of ['.', ',', ')', '"', '",', '"}', "'", '**', '~~', '*', '_', '~', ';:!?', ']', '}', '\\n', '\\",']) {
  searchUrlCases.push({ name: `trailing ${JSON.stringify(suffix)}`, text: plain + suffix, urls: [plain] });
}
searchUrlCases.push(
  { name: 'two URLs on one line', text: `${sourceUrls[1][1]}, ${sourceUrls[4][1]}.`, urls: [sourceUrls[1][1], sourceUrls[4][1]] },
  { name: 'unbalanced bracket stops before following text', text: `${plain})next`, urls: [plain] },
  { name: 'commas before following text remain URL characters', text: `${plain},next`, urls: [`${plain},next`] },
  { name: 'canonical host slash and fragment', text: 'https://EXAMPLE.test:443/report/#part', urls: ['https://EXAMPLE.test:443/report/#part'], sources: ['https://example.test/report'] },
  { name: 'encoded parentheses normalization', text: '[Mercury](https://en.wikipedia.org/wiki/Mercury_%28planet%29)', urls: ['https://en.wikipedia.org/wiki/Mercury_%28planet%29'], sources: ['https://en.wikipedia.org/wiki/Mercury_(planet)'] },
  { name: 'encoded unreserved normalization', text: 'https://example.test/%61bc', urls: ['https://example.test/%61bc'], sources: ['https://example.test/abc'] },
  { name: 'percent hex case normalization', text: 'https://example.test/a%2fb', urls: ['https://example.test/a%2fb'], sources: ['https://example.test/a%2Fb'] },
);
