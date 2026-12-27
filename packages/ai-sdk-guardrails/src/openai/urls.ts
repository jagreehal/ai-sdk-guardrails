/**
 * Allow-list URL checking for the "URL Filter" check. Anything that reads as a
 * link and can't be matched to the allow list is blocked.
 */

import { z } from 'zod';

const schemeSchema = z
  .string()
  .transform((scheme) =>
    scheme
      .trim()
      .toLowerCase()
      .replace(/:(?:\/\/)?$/, ''),
  )
  .pipe(z.string().min(1));

export const urlFilterConfigSchema = z.object({
  /** Domains, IPs, CIDR ranges or full URLs. Empty blocks every URL. */
  url_allow_list: z.array(z.string()).default([]),
  allowed_schemes: z.array(schemeSchema).min(1).default(['https']),
  block_userinfo: z.boolean().default(true),
  allow_subdomains: z.boolean().default(false),
});

export type URLFilterConfig = z.infer<typeof urlFilterConfigSchema>;

const HOSTLESS = new Set(
  ['data', 'javascript', 'vbscript', 'mailto'].map((name) => `${name}:`),
);

const HAS_SCHEME =
  /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:https?|ftp):|(?:data|javascript|vbscript|mailto):)/i;

const SCHEME_URL =
  /(?<![\w.+-])(?:[a-z][a-z0-9+.-]{0,30}:\/\/|(?:https?|ftp):[\\/]+|(?:data|javascript|vbscript|mailto):|(?<![:/])\/\/(?=[^\s/]+\.))[^\s<>"'`]+/gi;

const HOST = String.raw`(?:(?:[a-z0-9-]+\.)+[a-z]{2,}|(?:\d{1,3}\.){3}\d{1,3})(?![\w@-])`;

const BARE_HOST = new RegExp(
  String.raw`(?<![\w@./-])${HOST}(?::\d+)?(?:[/?#][^\s<>"'\x60]*)?`,
  'gi',
);

// Punctuation can join two links, as in "https://a.com,https://b.com/x,c.com".
const JOINT = new RegExp(
  String.raw`[,;|()[\]{}](?=[a-z][a-z0-9+.-]*:\/\/)|[,;|](?=${HOST})`,
  'i',
);

// Browsers drop tabs and newlines inside a scheme, so "java\nscript:" still runs.
const SPLIT_SCHEME = new RegExp(
  ['https', 'http', 'ftp', 'data', 'javascript', 'vbscript']
    .map((scheme) => {
      const letters = `${scheme}:`.split('').join(String.raw`[\t\n\r]*`);

      return String.raw`(?<!\w)${letters}(?=\S)`;
    })
    .join('|'),
  'gi',
);

/** Drops sentence punctuation and the closing bracket of a Markdown link. */
function trimUrl(token: string): string {
  const close = token.indexOf(')');

  // Past an unmatched ")", keep text that could still change the destination.
  const wrapped =
    close !== -1 &&
    !token.slice(0, close).includes('(') &&
    !/[@/\\]/.test(token.slice(close));

  return (wrapped ? token.slice(0, close) : token).replace(
    /[.,;:!?\]}*_]+$/,
    '',
  );
}

/** Every link in the text, with or without a scheme. */
export function findUrls(text: string): Array<string> {
  const found = new Set<string>();

  const addLinks = (token: string): void => {
    for (const url of token.split(JOINT)) {
      found.add(trimUrl(url));
    }
  };

  const rest = text.replaceAll(SCHEME_URL, (token) => {
    addLinks(token);

    return ' ';
  });

  for (const [token] of rest.matchAll(BARE_HOST)) {
    addLinks(token);
  }

  for (const [scheme] of text.matchAll(SPLIT_SCHEME)) {
    if (/[\t\n\r]/.test(scheme)) {
      found.add(scheme);
    }
  }

  found.delete('');

  return [...found];
}

function parseUrl(value: string): URL | undefined {
  const source = value.startsWith('//') ? `http:${value}` : value;

  return (
    URL.parse(HAS_SCHEME.test(source) ? source : `http://${source}`) ??
    undefined
  );
}

function ipToNumber(host: string): number | undefined {
  if (!z.ipv4().safeParse(host).success) {
    return undefined;
  }

  return host.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
}

function inCidr(host: string, entry: string): boolean {
  const [network = '', bits = ''] = entry.split('/');
  const address = ipToNumber(host);
  const base = ipToNumber(network);

  if (address === undefined || base === undefined) {
    return false;
  }

  const size = 2 ** (32 - Number(bits));

  return Math.floor(address / size) === Math.floor(base / size);
}

const bareHost = (url: URL): string =>
  url.hostname.replace(/^www\./, '').replace(/\.$/, '');

function hostMatches(url: URL, allowed: URL, subdomains: boolean): boolean {
  const host = bareHost(url);
  const allowedHost = bareHost(allowed);

  if (host === allowedHost) {
    return true;
  }

  return (
    subdomains &&
    ipToNumber(allowedHost) === undefined &&
    host.endsWith(`.${allowedHost}`)
  );
}

function pathMatches(url: URL, allowed: URL): boolean {
  const base = allowed.pathname.replace(/\/$/, '');

  return url.pathname === base || url.pathname.startsWith(`${base}/`);
}

function entryAllows(
  entry: string,
  value: string,
  subdomains: boolean,
): boolean {
  const url = parseUrl(value);

  if (url === undefined) {
    return false;
  }

  if (/^[\d.]+\/\d{1,2}$/.test(entry)) {
    return inCidr(url.hostname, entry);
  }

  const allowed = parseUrl(entry);

  if (allowed === undefined || allowed.hostname === '') {
    return false;
  }

  const bothHaveSchemes = HAS_SCHEME.test(entry) && HAS_SCHEME.test(value);

  return [
    hostMatches(url, allowed, subdomains),
    !bothHaveSchemes || url.protocol === allowed.protocol,
    allowed.port === '' || url.port === allowed.port,
    pathMatches(url, allowed),
    allowed.search === '' || url.search === allowed.search,
    allowed.hash === '' || url.hash === allowed.hash,
  ].every(Boolean);
}

/** Why a URL is blocked, or undefined when it is allowed. */
export function blockReason(
  value: string,
  config: URLFilterConfig,
): string | undefined {
  if (/[\t\n\r]/.test(value)) {
    return 'Control character inside the URL scheme';
  }

  const url = parseUrl(value);

  if (url === undefined) {
    return 'Invalid URL';
  }

  const scheme = url.protocol.slice(0, -1);

  if (HAS_SCHEME.test(value) && !config.allowed_schemes.includes(scheme)) {
    return `Blocked scheme: ${scheme}`;
  }

  if (config.block_userinfo && (url.username !== '' || url.password !== '')) {
    return 'Contains userinfo';
  }

  if (HOSTLESS.has(url.protocol)) {
    return undefined;
  }

  return config.url_allow_list.some((entry) =>
    entryAllows(entry.trim(), value, config.allow_subdomains),
  )
    ? undefined
    : 'Not in allow list';
}
