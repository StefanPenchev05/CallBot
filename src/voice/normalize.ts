// Only the narration copy is transformed. Identifiers with leading zeroes retain each digit.
const units =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' ',
  );
const tens = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
function cardinal(n: number): string {
  if (n < 20) return units[n]!;
  if (n < 100)
    return [tens[Math.floor(n / 10)], n % 10 ? units[n % 10] : ''].filter(Boolean).join(' ');
  for (const [scale, label] of [
    [1e9, 'billion'],
    [1e6, 'million'],
    [1000, 'thousand'],
    [100, 'hundred'],
  ] as const) {
    if (n >= scale) {
      const rest = n % scale;
      return (
        cardinal(Math.floor(n / scale)) +
        ' ' +
        label +
        (rest ? (rest < 100 ? ' and ' : ' ') + cardinal(rest) : '')
      );
    }
  }
  return String(n);
}
function number(raw: string): string {
  const digits = raw.replaceAll(',', '');
  return /^0\d/.test(digits) || digits.length > 12
    ? [...digits].map((d) => units[Number(d)]).join(' ')
    : cardinal(Number(digits));
}
const months =
  'January February March April May June July August September October November December'.split(
    ' ',
  );
const currency = {
  '£': ['pound', 'penny', 'pence'],
  $: ['dollar', 'cent', 'cents'],
  '€': ['euro', 'cent', 'cents'],
} as const;
const punctuation: Record<string, string> = {
  ':': 'colon',
  '/': 'slash',
  '.': 'dot',
  '?': 'question mark',
  '=': 'equals',
  '&': 'ampersand',
  '-': 'dash',
  _: 'underscore',
  '#': 'hash',
  '%': 'percent',
  '+': 'plus',
  '@': 'at',
  '~': 'tilde',
};
function speakAddress(address: string) {
  return address
    .replace(/[:/.?=&_#%+@~-]/g, (c) => ' ' + punctuation[c] + ' ')
    .replace(/ +/g, ' ')
    .trim();
}
function prose(text: string) {
  return text
    .replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (raw, year, month, day) => {
      const date = new Date(raw + 'T00:00:00Z');
      if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== raw) return raw;
      const n = Number(day),
        ord = n % 10;
      const suffix = n >= 11 && n <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][ord] ?? 'th');
      return n + suffix + ' of ' + months[Number(month) - 1] + ', ' + year;
    })
    .replace(
      /(?<![:\w])([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?\b(?!:)(?:\s*([ap]m)\b)?/gi,
      (_, hour, minute, seconds, period) => {
        const minutes =
          minute === '00'
            ? period
              ? ''
              : ' hundred hours'
            : ' ' + (minute.startsWith('0') ? 'oh ' : '') + cardinal(Number(minute));
        return (
          cardinal(Number(hour)) +
          minutes +
          (seconds
            ? ' and ' + cardinal(Number(seconds)) + (Number(seconds) === 1 ? ' second' : ' seconds')
            : '') +
          (period ? ' ' + period.toUpperCase().split('').join(' ') : '')
        );
      },
    )
    .replace(
      /([£$€])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?!\d|[,.]\d)/g,
      (_, sign: keyof typeof currency, whole: string, fraction: string | undefined) => {
        const [major, minor, plural] = currency[sign],
          cents = Number((fraction ?? '').padEnd(2, '0'));
        return (
          number(whole) +
          ' ' +
          major +
          (Number(whole.replaceAll(',', '')) === 1 ? '' : 's') +
          (cents ? ' and ' + cardinal(cents) + ' ' + (cents === 1 ? minor : plural) : '')
        );
      },
    )
    .replace(
      /\b(?:issue|pull request|PR)\s+#(\d+)\b/gi,
      (s, id) => s.slice(0, s.indexOf('#')).replace(/^PR\b/i, 'pull request') + number(id),
    )
    .replace(/(?<![\w/])#(\d+)\b/g, (_, id) => 'number ' + number(id))
    .replace(/\b(GitHub|API|CPU|GPU|MCP|TTS|STT|URL|HTTPS|HTTP|UTC|JSON)\b/g, (key) =>
      key === 'GitHub' ? 'Git Hub' : key === 'JSON' ? 'jay son' : key.split('').join(' '),
    )
    .replace(
      /(?<![\w£$€,./:+-])(\d+)\.(\d+)\b(?![./:]\w)/g,
      (_, whole, fraction: string) =>
        number(whole) + ' point ' + [...fraction].map((d) => units[Number(d)]).join(' '),
    )
    .replace(/(?<![\w,./:+-])(\d{1,3}(?:,\d{3})+|\d+)\b(?![,./:-]\w)/g, (_, n) => number(n));
}
export function normalizeSpeech(text: string): string {
  const plain = text
    .replace(/^ {0,3}```[^\n]*$/gm, '')
    .replace(/^ {0,3}(?:#{1,6}|>|[-*+])\s+/gm, '')
    .replace(/\*\*(.+?)\*\*|(?<!\w)__(.+?)__(?!\w)/g, (_, a, b) => a ?? b)
    .replace(/(?<!\w)([*_])([^\n]+?)\1(?!\w)/g, '$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)');
  // Protect URLs and owner/repository references from prose number and acronym rules.
  return plain
    .split(/(https?:\/\/[^\s<>()]+|\b[\w.-]+\/[A-Za-z][\w.-]*(?:#\d+)?)/g)
    .map((part, i) => {
      if (!(i % 2)) return prose(part);
      const tail = part.match(/[.,!?]+$/)?.[0] ?? '';
      const value = part.slice(0, part.length - tail.length);
      return (
        (value.includes('://')
          ? speakAddress(value).replace(
              /^https? /,
              (scheme) => scheme.trim().toUpperCase().split('').join(' ') + ' ',
            )
          : speakAddress(value).replace(/ hash (\d+)$/, (_, id) => ' issue ' + number(id))) + tail
      );
    })
    .join('')
    .replace(/([^.!?\s])[^\S\n]*\n\s*\n/g, '$1.\n')
    .trim();
}
