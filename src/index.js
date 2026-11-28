import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

export const DEFAULT_USER_AGENT =
	'send-webmentions/1.0 (+https://github.com/edstuurman/send-webmentions)';
export const DEFAULT_CONTENT_DIR = 'src/content/blog';
export const DEFAULT_URL_PREFIX = '/blog/';
export const DEFAULT_CACHE_PATH = '.cache/webmentions-sent.json';
export const DEFAULT_TIMEOUT_MS = 7000;
export const MAX_HTML_BYTES = 262144; // 256 KB streaming cap
export const DEFAULT_MAX_REDIRECTS = 5;

export const IGNORED_EXTENSIONS = new Set([
	'.png',
	'.jpg',
	'.jpeg',
	'.gif',
	'.webp',
	'.avif',
	'.svg',
	'.ico',
	'.pdf',
	'.mp4',
	'.webm',
	'.mp3',
	'.wav',
	'.zip',
	'.tar',
	'.gz',
	'.css',
	'.js',
	'.json',
	'.xml',
	'.woff',
	'.woff2',
]);

const WEBMENTION_RELS = new Set([
	'webmention',
	'http://webmention.org/',
	'https://webmention.org/',
]);

/**
 * Parse a site origin string and return its canonical HTTP(S) origin.
 * @param {string} siteOrigin
 * @returns {string}
 */
export function normalizeSiteOrigin(siteOrigin) {
	if (!siteOrigin || typeof siteOrigin !== 'string') {
		throw new Error('siteOrigin is required (e.g. "https://example.com").');
	}
	let parsed;
	try {
		parsed = new URL(siteOrigin.trim());
	} catch {
		throw new Error(`Invalid site origin URL: "${siteOrigin}"`);
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error(`siteOrigin must use http: or https: (received: "${siteOrigin}")`);
	}
	return parsed.origin;
}

/**
 * Extract lowercase hostname from a URL origin or hostname string.
 * @param {string} siteOrigin
 * @returns {string}
 */
function extractHostname(siteOrigin) {
	if (!siteOrigin || typeof siteOrigin !== 'string') return '';
	const trimmed = siteOrigin.trim();
	if (!trimmed) return '';
	try {
		const url = trimmed.includes('://') ? new URL(trimmed) : new URL(`https://${trimmed}`);
		return url.hostname.toLowerCase().replace(/\.+$/, '');
	} catch {
		return trimmed.toLowerCase().replace(/\.+$/, '');
	}
}

/**
 * Strip IPv6 brackets and zone index if present.
 * @param {string} host
 * @returns {string}
 */
function unwrapIpv6(host) {
	let bare = host;
	if (bare.startsWith('[') && bare.endsWith(']')) {
		bare = bare.slice(1, -1);
	}
	const zoneIdx = bare.indexOf('%');
	if (zoneIdx !== -1) {
		bare = bare.slice(0, zoneIdx);
	}
	return bare;
}

/**
 * Check if an IPv4 dotted-quad string falls within private, loopback, link-local, or reserved ranges.
 * @param {string} ipv4
 * @param {{ allowLoopback?: boolean }} [opts]
 * @returns {{ matched: boolean, internal: boolean }}
 */
function classifyIpv4(ipv4, { allowLoopback = false } = {}) {
	const match = ipv4.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (!match) return { matched: false, internal: false };

	const a = Number(match[1]);
	const b = Number(match[2]);
	const c = Number(match[3]);
	const d = Number(match[4]);
	if (a > 255 || b > 255 || c > 255 || d > 255) {
		return { matched: false, internal: false };
	}

	if (a === 127) {
		return { matched: true, internal: !allowLoopback };
	}
	if (a === 0) return { matched: true, internal: true };
	if (a === 10) return { matched: true, internal: true };
	if (a === 169 && b === 254) return { matched: true, internal: true };
	if (a === 172 && b >= 16 && b <= 31) return { matched: true, internal: true };
	if (a === 192 && b === 168) return { matched: true, internal: true };
	if (a === 100 && b >= 64 && b <= 127) return { matched: true, internal: true };

	return { matched: true, internal: false };
}

/**
 * Check whether an unwrapped IPv6 address is loopback, unspecified, ULA, link-local, or IPv4-mapped internal.
 * @param {string} ip6
 * @param {{ allowLoopback?: boolean }} [opts]
 * @returns {boolean}
 */
function isInternalIpv6(ip6, { allowLoopback = false } = {}) {
	if (!ip6.includes(':')) return false;

	if (ip6 === '::1' || ip6 === '0:0:0:0:0:0:0:1') {
		return !allowLoopback;
	}
	if (ip6 === '::' || ip6 === '0:0:0:0:0:0:0:0') {
		return true;
	}

	// IPv4-mapped IPv6: ::ffff:a.b.c.d or ::ffff:xxxx:yyyy
	if (ip6.startsWith('::ffff:')) {
		const rest = ip6.slice('::ffff:'.length);
		const dotted = classifyIpv4(rest, { allowLoopback });
		if (dotted.matched) return dotted.internal;

		const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
		if (hexMatch) {
			const hi = parseInt(hexMatch[1], 16);
			const lo = parseInt(hexMatch[2], 16);
			const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
			return classifyIpv4(ipv4, { allowLoopback }).internal;
		}
	}

	// Unique Local Address (fc00::/7 -> fc00..fdff)
	if (/^f[cd][0-9a-f]{0,2}:/i.test(ip6)) return true;

	// Link-local unicast (fe80::/10 -> fe80..febf)
	if (/^fe[89ab][0-9a-f]?:/i.test(ip6)) return true;

	return false;
}

/**
 * Determine whether a hostname points to an internal, loopback, link-local, RFC1918,
 * IPv6 ULA/link-local, or same-origin host relative to `siteOrigin`.
 *
 * @param {string} hostname
 * @param {string} [siteOrigin]
 * @param {{ allowLocalhostForTest?: boolean }} [options]
 * @returns {boolean}
 */
export function isInternalHost(hostname, siteOrigin = '', options = {}) {
	const allowLoopback = options?.allowLocalhostForTest === true;
	const host = (hostname || '').trim().toLowerCase().replace(/\.+$/, '');
	if (!host) return true;

	const unwrapped = unwrapIpv6(host);

	// Check siteOrigin match first (unless siteOrigin itself is loopback during test bypass)
	const siteHost = extractHostname(siteOrigin);
	if (siteHost) {
		const siteUnwrapped = unwrapIpv6(siteHost);
		const siteIsIpOrLocal =
			siteHost === 'localhost' ||
			siteHost.endsWith('.localhost') ||
			classifyIpv4(siteHost).matched ||
			siteUnwrapped.includes(':');

		if (siteIsIpOrLocal) {
			if (host === siteHost && !allowLoopback) {
				return true;
			}
		} else {
			const apex = siteHost.startsWith('www.') ? siteHost.slice(4) : siteHost;
			if (
				host === siteHost ||
				host === apex ||
				host === `www.${apex}` ||
				host.endsWith(`.${apex}`)
			) {
				return true;
			}
		}
	}

	// Loopback hostnames
	if (host === 'localhost' || host.endsWith('.localhost')) {
		return !allowLoopback;
	}

	// Local/internal DNS suffixes
	if (host.endsWith('.local') || host.endsWith('.internal')) {
		return true;
	}

	// IPv4 literal check
	const ipv4 = classifyIpv4(host, { allowLoopback });
	if (ipv4.matched) return ipv4.internal;

	// IPv6 literal check
	if (unwrapped.includes(':')) {
		return isInternalIpv6(unwrapped, { allowLoopback });
	}

	return false;
}

/**
 * Validate a URL for SSRF safety and HTTP(S) protocol.
 * @param {string} rawUrl
 * @param {{ siteOrigin?: string, allowLocalhostForTest?: boolean }} [options]
 * @returns {URL}
 */
function assertSafeHttpUrl(rawUrl, options = {}) {
	let parsed;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error(`Invalid URL: ${rawUrl}`);
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error(`Unsupported protocol "${parsed.protocol}" for URL: ${rawUrl}`);
	}
	if (isInternalHost(parsed.hostname, options.siteOrigin, {
		allowLocalhostForTest: options.allowLocalhostForTest,
	})) {
		throw new Error(`Blocked internal/SSRF URL: ${rawUrl}`);
	}
	return parsed;
}

/**
 * Normalize and validate an outbound candidate URL.
 * Returns null for non-HTTP(S), internal hosts, or ignored static asset extensions.
 * @param {string} candidate
 * @param {{ siteOrigin?: string, allowLocalhostForTest?: boolean }} [options]
 * @returns {string | null}
 */
function normalizeCandidateUrl(candidate, options = {}) {
	let parsed;
	try {
		parsed = new URL(candidate);
	} catch {
		return null;
	}

	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		return null;
	}
	if (
		isInternalHost(parsed.hostname, options.siteOrigin, {
			allowLocalhostForTest: options.allowLocalhostForTest,
		})
	) {
		return null;
	}

	const ext = path.posix.extname(parsed.pathname.toLowerCase());
	if (ext && IGNORED_EXTENSIONS.has(ext)) {
		return null;
	}

	return parsed.href;
}

/**
 * Trim trailing prose punctuation and unbalanced closing parentheses from a bare URL.
 * @param {string} rawUrl
 * @returns {string}
 */
function cleanBareUrl(rawUrl) {
	let cleaned = rawUrl.replace(/[.,;:!?]+$/, '');
	while (cleaned.endsWith(')')) {
		const openCount = (cleaned.match(/\(/g) || []).length;
		const closeCount = (cleaned.match(/\)/g) || []).length;
		if (closeCount > openCount) {
			cleaned = cleaned.slice(0, -1).replace(/[.,;:!?]+$/, '');
		} else {
			break;
		}
	}
	return cleaned;
}

/**
 * Extract unique, normalized external HTTP(S) URLs from raw Markdown content.
 * Strips YAML frontmatter, fenced/inline code, Markdown images, trailing punctuation,
 * static assets, and internal/same-origin hosts.
 *
 * @param {string} rawMarkdown
 * @param {string | { siteOrigin?: string, allowLocalhostForTest?: boolean }} [siteOriginOrOptions]
 * @returns {string[]}
 */
export function extractExternalUrls(rawMarkdown, siteOriginOrOptions = {}) {
	const opts =
		typeof siteOriginOrOptions === 'string'
			? { siteOrigin: siteOriginOrOptions }
			: siteOriginOrOptions || {};

	// 1. Strip YAML frontmatter
	let text = rawMarkdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');

	// 2. Strip fenced code blocks and inline code
	text = text.replace(/```[\s\S]*?```/g, ' ');
	text = text.replace(/~~~[\s\S]*?~~~/g, ' ');
	text = text.replace(/`[^`\n]+`/g, ' ');

	// 3. Strip markdown images before matching links
	text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
	text = text.replace(/!\[[^\]]*\]\[[^\]]*\]/g, ' ');

	const urls = new Set();
	const addCandidate = (raw) => {
		const normalized = normalizeCandidateUrl(raw, opts);
		if (normalized) urls.add(normalized);
	};

	// 4a. Markdown inline links: [text](url "optional title")
	text = text.replace(
		/\[[^\]]*\]\((https?:\/\/[^\s)]+)(?:\s+["'][^"']*["'])?\)/g,
		(_, url) => {
			addCandidate(url);
			return ' ';
		}
	);

	// 4b. Reference link definitions: [id]: https://...
	text = text.replace(/^\s*\[[^\]]+\]:\s*(https?:\/\/\S+)/gm, (_, url) => {
		addCandidate(url);
		return ' ';
	});

	// 4c. Markdown autolinks: <https://...>
	text = text.replace(/<(https?:\/\/[^>\s]+)>/g, (_, url) => {
		addCandidate(url);
		return ' ';
	});

	// 4d. HTML anchors: <a ... href="https://...">
	text = text.replace(
		/<a\b[^>]*\bhref\s*=\s*(?:"(https?:\/\/[^"]+)"|'(https?:\/\/[^']+)')/gi,
		(_, dq, sq) => {
			addCandidate(dq || sq);
			return ' ';
		}
	);

	// 4e. Bare URLs in prose
	const bareRegex = /\bhttps?:\/\/[^\s<>"'\]]+/g;
	for (const match of text.matchAll(bareRegex)) {
		addCandidate(cleanBareUrl(match[0]));
	}

	return Array.from(urls);
}

/**
 * Split an HTTP Link header value into individual entries respecting <...> and "...".
 * @param {string} headerValue
 * @returns {string[]}
 */
function splitLinkHeader(headerValue) {
	const entries = [];
	let current = '';
	let inAngles = false;
	let inQuotes = false;

	for (let i = 0; i < headerValue.length; i++) {
		const ch = headerValue[i];
		if (ch === '\\' && inQuotes && i + 1 < headerValue.length) {
			current += ch + headerValue[++i];
			continue;
		}
		if (ch === '<' && !inQuotes) inAngles = true;
		else if (ch === '>' && !inQuotes) inAngles = false;
		else if (ch === '"' && !inAngles) inQuotes = !inQuotes;

		if (ch === ',' && !inAngles && !inQuotes) {
			if (current.trim()) entries.push(current.trim());
			current = '';
		} else {
			current += ch;
		}
	}

	if (current.trim()) entries.push(current.trim());
	return entries;
}

/**
 * Check whether a space-delimited rel value contains a valid Webmention relation.
 * @param {string} relValue
 * @returns {boolean}
 */
function hasWebmentionRel(relValue) {
	if (!relValue) return false;
	const tokens = relValue.trim().toLowerCase().split(/\s+/);
	return tokens.some((token) => WEBMENTION_RELS.has(token));
}

/**
 * Resolve a discovered href against the response base URL, enforce HTTP(S), and check SSRF.
 * @param {string} href
 * @param {string} baseUrl
 * @param {{ siteOrigin?: string, allowLocalhostForTest?: boolean }} [securityOpts]
 * @returns {string | null}
 */
function resolveEndpointUrl(href, baseUrl, securityOpts = {}) {
	const cleanHref = href
		.replace(/&amp;/gi, '&')
		.replace(/&#38;/g, '&')
		.replace(/&#x26;/gi, '&')
		.trim();
	let resolved;
	try {
		resolved = new URL(cleanHref, baseUrl);
	} catch {
		return null;
	}
	if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
		return null;
	}
	assertSafeHttpUrl(resolved.href, securityOpts);
	return resolved.href;
}

/**
 * Extract a Webmention endpoint from an HTTP Link header string.
 * @param {string | null} linkHeader
 * @param {string} baseUrl
 * @param {{ siteOrigin?: string, allowLocalhostForTest?: boolean }} [securityOpts]
 * @returns {string | null}
 */
function findWebmentionInLinkHeader(linkHeader, baseUrl, securityOpts = {}) {
	if (!linkHeader) return null;

	for (const entry of splitLinkHeader(linkHeader)) {
		const match = entry.match(/^<([^>]*)>(.*)$/);
		if (!match) continue;
		const [, rawHref, rawParams] = match;

		const paramRegex = /;\s*([^=;\s]+)\s*=\s*(?:"([^"]*)"|([^;\s]*))/g;
		for (const param of rawParams.matchAll(paramRegex)) {
			const key = param[1].toLowerCase();
			if (key !== 'rel') continue;
			const value = param[2] !== undefined ? param[2] : param[3] || '';
			if (hasWebmentionRel(value)) {
				const resolved = resolveEndpointUrl(rawHref, baseUrl, securityOpts);
				if (resolved) return resolved;
			}
		}
	}

	return null;
}

/**
 * Extract a Webmention endpoint from HTML <link> or <a> tags in document order.
 * @param {string} html
 * @param {string} baseUrl
 * @param {{ siteOrigin?: string, allowLocalhostForTest?: boolean }} [securityOpts]
 * @returns {string | null}
 */
function findWebmentionInHtml(html, baseUrl, securityOpts = {}) {
	const cleanedHtml = html.replace(/<!--[\s\S]*?-->/g, '');
	const tagRegex = /<(?:link|a)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
	const attrRegex = /\b([a-zA-Z_:][\w:.-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

	for (const tagMatch of cleanedHtml.matchAll(tagRegex)) {
		const tag = tagMatch[0];
		let relValue = '';
		let hrefValue;

		const firstSpace = tag.search(/\s/);
		if (firstSpace === -1) continue;
		const attrSlice = tag.slice(firstSpace);

		for (const attr of attrSlice.matchAll(attrRegex)) {
			const name = attr[1].toLowerCase();
			const val = attr[2] ?? attr[3] ?? attr[4] ?? '';
			if (name === 'rel') relValue = val;
			else if (name === 'href' && hrefValue === undefined) hrefValue = val;
		}

		if (hrefValue !== undefined && hasWebmentionRel(relValue)) {
			const resolved = resolveEndpointUrl(hrefValue, baseUrl, securityOpts);
			if (resolved) return resolved;
		}
	}

	return null;
}

/**
 * Perform a fetch request following redirects manually, re-checking SSRF safety on every hop.
 * @param {string} initialUrl
 * @param {RequestInit} [fetchOptions]
 * @param {{ siteOrigin?: string, timeoutMs?: number, maxRedirects?: number, allowLocalhostForTest?: boolean }} [securityOpts]
 * @returns {Promise<{ response: Response, finalUrl: string }>}
 */
async function fetchWithSafeRedirects(initialUrl, fetchOptions = {}, securityOpts = {}) {
	const timeoutMs = securityOpts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxRedirects = securityOpts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

	let currentUrl = initialUrl;
	let currentMethod = (fetchOptions.method || 'GET').toUpperCase();
	let currentBody = fetchOptions.body;
	let currentHeaders = { ...(fetchOptions.headers || {}) };

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);

	try {
		for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
			assertSafeHttpUrl(currentUrl, securityOpts);

			const res = await fetch(currentUrl, {
				...fetchOptions,
				method: currentMethod,
				headers: currentHeaders,
				body: currentBody,
				redirect: 'manual',
				signal: controller.signal,
			});

			if (res.status >= 300 && res.status < 400) {
				const location = res.headers.get('location');
				await res.body?.cancel?.().catch(() => {});

				if (!location) {
					return { response: res, finalUrl: currentUrl };
				}
				if (redirectCount >= maxRedirects) {
					throw new Error(`Too many redirects (max ${maxRedirects}) for ${initialUrl}`);
				}

				currentUrl = new URL(location, currentUrl).href;

				// Per Fetch spec, 301/302/303 downgrade POST to GET without body; 307/308 preserve method & body.
				if (
					currentMethod === 'POST' &&
					(res.status === 301 || res.status === 302 || res.status === 303)
				) {
					currentMethod = 'GET';
					currentBody = undefined;
					delete currentHeaders['Content-Type'];
					delete currentHeaders['content-type'];
				}
				continue;
			}

			return { response: res, finalUrl: currentUrl };
		}

		throw new Error(`Too many redirects for ${initialUrl}`);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Discover a target URL's Webmention endpoint per W3C Webmention Section 3.1.2.
 * Checks HTTP Link headers first (HEAD then GET), then HTML <link>/<a> tags
 * within a streaming 256 KB cap, enforcing SSRF protections across all redirects.
 *
 * @param {string} targetUrl
 * @param {{
 *   siteOrigin?: string,
 *   userAgent?: string,
 *   timeoutMs?: number,
 *   maxHtmlBytes?: number,
 *   maxRedirects?: number,
 *   allowLocalhostForTest?: boolean,
 * }} [options]
 * @returns {Promise<string | null>}
 */
export async function discoverWebmentionEndpoint(targetUrl, options = {}) {
	const userAgent = options.userAgent || DEFAULT_USER_AGENT;
	const maxHtmlBytes = options.maxHtmlBytes ?? MAX_HTML_BYTES;
	const securityOpts = {
		siteOrigin: options.siteOrigin,
		timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
		allowLocalhostForTest: options.allowLocalhostForTest === true,
	};

	// Validate initial target before making any network request
	assertSafeHttpUrl(targetUrl, securityOpts);

	// 1. HEAD request first — Link header takes precedence per W3C Section 3.1.2
	try {
		const { response: headRes, finalUrl: headFinalUrl } = await fetchWithSafeRedirects(
			targetUrl,
			{
				method: 'HEAD',
				headers: { 'User-Agent': userAgent },
			},
			securityOpts
		);
		const headEndpoint = findWebmentionInLinkHeader(
			headRes.headers.get('link'),
			headFinalUrl,
			securityOpts
		);
		if (headEndpoint) return headEndpoint;
	} catch (err) {
		// Re-throw SSRF errors immediately; ignore servers that drop/reject HEAD.
		if (err instanceof Error && err.message.startsWith('Blocked internal/SSRF')) {
			throw err;
		}
	}

	// 2. Fallback to GET with streaming 256 KB cap
	const { response: getRes, finalUrl: getFinalUrl } = await fetchWithSafeRedirects(
		targetUrl,
		{
			method: 'GET',
			headers: {
				'User-Agent': userAgent,
				Accept: 'text/html, application/xhtml+xml;q=0.9, */*;q=0.1',
			},
		},
		securityOpts
	);

	const linkEndpoint = findWebmentionInLinkHeader(
		getRes.headers.get('link'),
		getFinalUrl,
		securityOpts
	);
	if (linkEndpoint) {
		await getRes.body?.cancel?.().catch(() => {});
		return linkEndpoint;
	}

	if (!getRes.ok) {
		await getRes.body?.cancel?.().catch(() => {});
		throw new Error(`HTTP ${getRes.status} ${getRes.statusText} during GET discovery`);
	}

	const contentType = (getRes.headers.get('content-type') || '').toLowerCase();
	if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
		await getRes.body?.cancel?.().catch(() => {});
		return null;
	}

	if (!getRes.body) return null;

	const reader = getRes.body.getReader();
	const decoder = new TextDecoder('utf-8', { fatal: false });
	let html = '';
	let totalBytes = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;

			const remaining = maxHtmlBytes - totalBytes;
			if (remaining <= 0) {
				await reader.cancel().catch(() => {});
				break;
			}

			if (value.byteLength > remaining) {
				html += decoder.decode(value.subarray(0, remaining), { stream: false });
				totalBytes += remaining;
				await reader.cancel().catch(() => {});
				break;
			}

			html += decoder.decode(value, { stream: true });
			totalBytes += value.byteLength;
		}
	} finally {
		html += decoder.decode();
	}

	return findWebmentionInHtml(html, getFinalUrl, securityOpts);
}

/**
 * Dispatch a W3C Webmention POST notification (`application/x-www-form-urlencoded`).
 * Enforces SSRF protection across the endpoint URL and any redirects.
 *
 * @param {string} endpointUrl
 * @param {string} sourceUrl
 * @param {string} targetUrl
 * @param {{
 *   siteOrigin?: string,
 *   userAgent?: string,
 *   timeoutMs?: number,
 *   maxRedirects?: number,
 *   allowLocalhostForTest?: boolean,
 * }} [options]
 * @returns {Promise<{ ok: boolean, status: number, statusText: string }>}
 */
export async function sendWebmention(endpointUrl, sourceUrl, targetUrl, options = {}) {
	const userAgent = options.userAgent || DEFAULT_USER_AGENT;
	const securityOpts = {
		siteOrigin: options.siteOrigin,
		timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
		allowLocalhostForTest: options.allowLocalhostForTest === true,
	};

	const body = `source=${encodeURIComponent(sourceUrl)}&target=${encodeURIComponent(targetUrl)}`;
	const { response: res } = await fetchWithSafeRedirects(
		endpointUrl,
		{
			method: 'POST',
			headers: {
				'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
				'User-Agent': userAgent,
			},
			body,
		},
		securityOpts
	);

	await res.body?.cancel?.().catch(() => {});
	const ok = res.status === 200 || res.status === 201 || res.status === 202;
	return { ok, status: res.status, statusText: res.statusText };
}

/**
 * Load the sent-webmentions cache from disk.
 * @param {string} [cachePath]
 * @returns {{ version: number, sent: Record<string, { source: string, target: string, endpoint: string, status: number, sentAt: string }> }}
 */
export function loadCache(cachePath = DEFAULT_CACHE_PATH) {
	const resolved = path.resolve(cachePath);
	if (!fs.existsSync(resolved)) {
		return { version: 1, sent: {} };
	}
	try {
		const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
		if (raw && typeof raw === 'object' && raw.sent && typeof raw.sent === 'object') {
			return { version: 1, sent: raw.sent };
		}
	} catch (err) {
		console.warn(
			`[send-webmentions] Warning: failed to parse cache (${err.message}); starting fresh.`
		);
	}
	return { version: 1, sent: {} };
}

/**
 * Persist the sent-webmentions cache to disk.
 * @param {string} cachePath
 * @param {{ version: number, sent: Record<string, object> }} cache
 */
export function saveCache(cachePath, cache) {
	const resolved = path.resolve(cachePath || DEFAULT_CACHE_PATH);
	fs.mkdirSync(path.dirname(resolved), { recursive: true });
	fs.writeFileSync(resolved, JSON.stringify(cache, null, 2) + '\n', 'utf8');
}

/**
 * Normalize URL prefix to begin and end with `/`.
 * @param {string} [prefix]
 * @returns {string}
 */
function normalizeUrlPrefix(prefix = DEFAULT_URL_PREFIX) {
	let p = (prefix || '/').trim();
	if (!p.startsWith('/')) p = `/${p}`;
	if (!p.endsWith('/')) p = `${p}/`;
	return p;
}

/**
 * Derive a post's slug and canonical source URL from its file path.
 * @param {string} filePath
 * @param {{ siteOrigin: string, contentDir?: string, urlPrefix?: string, sourceUrl?: string }} options
 * @returns {{ slug: string, sourceUrl: string }}
 */
function resolvePostSourceUrl(filePath, options) {
	const origin = normalizeSiteOrigin(options.siteOrigin);
	const prefix = normalizeUrlPrefix(options.urlPrefix);

	let slug;
	if (options.contentDir) {
		const rel = path.relative(path.resolve(options.contentDir), path.resolve(filePath));
		if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
			slug = rel.split(path.sep).join('/').replace(/\.(md|mdx)$/i, '').replace(/\/index$/i, '');
		}
	}
	if (!slug) {
		slug = path.basename(filePath).replace(/\.(md|mdx)$/i, '');
	}

	const sourceUrl = options.sourceUrl || `${origin}${prefix}${slug}/`;
	return { slug, sourceUrl };
}

/**
 * Process a single Markdown/MDX file: extract outbound URLs, discover Webmention
 * endpoints, send Webmentions, and update the provided cache object in place.
 *
 * @param {string} filePath
 * @param {{
 *   siteOrigin: string,
 *   contentDir?: string,
 *   urlPrefix?: string,
 *   sourceUrl?: string,
 *   cache?: { version: number, sent: Record<string, any> },
 *   dryRun?: boolean,
 *   force?: boolean,
 *   limit?: number,
 *   userAgent?: string,
 *   timeoutMs?: number,
 *   maxHtmlBytes?: number,
 *   maxRedirects?: number,
 *   allowLocalhostForTest?: boolean,
 *   logger?: { log?: Function, warn?: Function },
 * }} options
 */
export async function processMarkdownFile(filePath, options) {
	if (!options?.siteOrigin) {
		throw new Error('processMarkdownFile requires options.siteOrigin');
	}

	const siteOrigin = normalizeSiteOrigin(options.siteOrigin);
	const cache = options.cache || { version: 1, sent: {} };
	const dryRun = Boolean(options.dryRun);
	const force = Boolean(options.force);
	const limit = options.limit ?? Infinity;
	const logger = options.logger ?? console;
	const allowLocalhostForTest = options.allowLocalhostForTest === true;

	const { slug, sourceUrl } = resolvePostSourceUrl(filePath, {
		siteOrigin,
		contentDir: options.contentDir,
		urlPrefix: options.urlPrefix,
		sourceUrl: options.sourceUrl,
	});

	const rawMarkdown = fs.readFileSync(filePath, 'utf8');
	const targetUrls = extractExternalUrls(rawMarkdown, {
		siteOrigin,
		allowLocalhostForTest,
	});

	logger.log?.(
		`[send-webmentions] ${slug}: ${targetUrls.length} external URL(s) extracted (${sourceUrl})`
	);

	let processedCount = 0;
	let sentCount = 0;
	let cachedSkipCount = 0;
	let noEndpointCount = 0;
	let errorCount = 0;
	let limitReached = false;
	let cacheDirty = false;
	const results = [];

	for (const targetUrl of targetUrls) {
		if (processedCount >= limit) {
			limitReached = true;
			break;
		}

		const cacheKey = `${sourceUrl} -> ${targetUrl}`;
		if (!force && cache.sent[cacheKey]) {
			cachedSkipCount++;
			results.push({ targetUrl, status: 'cached' });
			continue;
		}

		processedCount++;

		let endpointUrl;
		try {
			endpointUrl = await discoverWebmentionEndpoint(targetUrl, {
				siteOrigin,
				userAgent: options.userAgent,
				timeoutMs: options.timeoutMs,
				maxHtmlBytes: options.maxHtmlBytes,
				maxRedirects: options.maxRedirects,
				allowLocalhostForTest,
			});
		} catch (err) {
			errorCount++;
			logger.warn?.(
				`[send-webmentions] ⚠️  Discovery failed for ${targetUrl}: ${err.message}`
			);
			results.push({ targetUrl, status: 'discovery-error', error: err.message });
			continue;
		}

		if (!endpointUrl) {
			noEndpointCount++;
			logger.log?.(`[send-webmentions]   - ${targetUrl} (no Webmention endpoint)`);
			results.push({ targetUrl, status: 'no-endpoint' });
			continue;
		}

		if (dryRun) {
			logger.log?.(
				`[send-webmentions]   ✓ [dry-run] ${targetUrl} -> endpoint ${endpointUrl}`
			);
			results.push({ targetUrl, status: 'dry-run', endpointUrl });
			continue;
		}

		try {
			const res = await sendWebmention(endpointUrl, sourceUrl, targetUrl, {
				siteOrigin,
				userAgent: options.userAgent,
				timeoutMs: options.timeoutMs,
				maxRedirects: options.maxRedirects,
				allowLocalhostForTest,
			});

			if (res.ok) {
				sentCount++;
				cache.sent[cacheKey] = {
					source: sourceUrl,
					target: targetUrl,
					endpoint: endpointUrl,
					status: res.status,
					sentAt: new Date().toISOString(),
				};
				cacheDirty = true;
				logger.log?.(
					`[send-webmentions]   ✓ Sent (${res.status}) ${targetUrl} -> ${endpointUrl}`
				);
				results.push({ targetUrl, status: 'sent', endpointUrl, httpStatus: res.status });
			} else {
				errorCount++;
				logger.warn?.(
					`[send-webmentions] ⚠️  POST failed (${res.status} ${res.statusText}) for ${targetUrl} -> ${endpointUrl}`
				);
				results.push({
					targetUrl,
					status: 'send-error',
					endpointUrl,
					httpStatus: res.status,
					error: `HTTP ${res.status} ${res.statusText}`,
				});
			}
		} catch (err) {
			errorCount++;
			logger.warn?.(
				`[send-webmentions] ⚠️  POST error for ${targetUrl} -> ${endpointUrl}: ${err.message}`
			);
			results.push({ targetUrl, status: 'send-error', endpointUrl, error: err.message });
		}
	}

	return {
		filePath,
		slug,
		sourceUrl,
		extractedCount: targetUrls.length,
		processedCount,
		sentCount,
		cachedSkipCount,
		noEndpointCount,
		errorCount,
		limitReached,
		cacheDirty,
		results,
	};
}

/**
 * List all Markdown/MDX files inside a directory recursively, sorted descending.
 * @param {string} dir
 * @returns {string[]}
 */
function listMarkdownFilesDesc(dir) {
	if (!fs.existsSync(dir)) return [];
	const entries = fs.readdirSync(dir, { withFileTypes: true });
	const files = [];
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...listMarkdownFilesDesc(full));
		} else if (entry.isFile() && /\.(md|mdx)$/i.test(entry.name)) {
			files.push(full);
		}
	}
	return files.sort().reverse();
}

/**
 * Resolve target Markdown files from options or CI git diff detection.
 * @param {{
 *   cwd: string,
 *   contentDir: string,
 *   files?: string[],
 *   slug?: string | null,
 *   latest?: boolean,
 *   all?: boolean,
 * }} opts
 * @returns {string[]}
 */
function resolveTargetFiles(opts) {
	if (Array.isArray(opts.files) && opts.files.length > 0) {
		return opts.files.map((f) => path.resolve(opts.cwd, f));
	}

	const absContentDir = path.resolve(opts.cwd, opts.contentDir);

	if (opts.slug !== undefined && opts.slug !== null) {
		const rawSlug = String(opts.slug).trim();
		if (!rawSlug) {
			throw new Error('--slug cannot be empty.');
		}

		// Allow direct file path passed as positional arg or --slug
		const directPath = path.resolve(opts.cwd, rawSlug);
		if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
			return [directPath];
		}

		const cleanSlug = rawSlug.replace(/\.(md|mdx)$/i, '');
		const candidates = [
			path.join(absContentDir, `${cleanSlug}.md`),
			path.join(absContentDir, `${cleanSlug}.mdx`),
			path.join(absContentDir, cleanSlug, 'index.md'),
			path.join(absContentDir, cleanSlug, 'index.mdx'),
		];
		let matched = candidates.find((p) => fs.existsSync(p));

		if (!matched) {
			const allFiles = listMarkdownFilesDesc(absContentDir);
			matched = allFiles.find((f) => path.basename(f).includes(cleanSlug));
		}

		if (!matched) {
			throw new Error(`Article not found: ${rawSlug}`);
		}
		return [matched];
	}

	const allDesc = listMarkdownFilesDesc(absContentDir);
	if (opts.all) return allDesc;
	if (opts.latest) return allDesc.length > 0 ? [allDesc[0]] : [];

	// Default CI mode: detect added/modified markdown files via git diff-tree
	const commitSha = process.env.CI_COMMIT_SHA || process.env.GITHUB_SHA || 'HEAD';
	const commands = [
		`git diff-tree --no-commit-id --diff-filter=AM -r --name-only ${commitSha}`,
		'git diff --diff-filter=AM --name-only HEAD~1 HEAD',
	];

	let gitRoot = opts.cwd;
	try {
		gitRoot = execSync('git rev-parse --show-toplevel', {
			encoding: 'utf8',
			cwd: opts.cwd,
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
	} catch {
		// Not a git repository or git unavailable
	}

	const relContentDir = path
		.relative(gitRoot, absContentDir)
		.split(path.sep)
		.join('/')
		.replace(/\/+$/, '');
	const prefixCheck = relContentDir ? `${relContentDir}/` : '';

	for (const cmd of commands) {
		try {
			const output = execSync(cmd, {
				encoding: 'utf8',
				cwd: gitRoot,
				stdio: ['ignore', 'pipe', 'ignore'],
			});
			const gitFiles = output
				.split('\n')
				.map((s) => s.trim())
				.filter(
					(f) =>
						f &&
						(!prefixCheck || f.startsWith(prefixCheck)) &&
						/\.(md|mdx)$/i.test(f)
				)
				.map((f) => path.join(gitRoot, f))
				.filter((f) => fs.existsSync(f));
			if (gitFiles.length > 0) {
				return Array.from(new Set(gitFiles)).sort().reverse();
			}
		} catch {
			// Try fallback command or --latest
		}
	}

	return allDesc.length > 0 ? [allDesc[0]] : [];
}

/**
 * Run the full Webmention workflow: either direct single-mention (`source` + `target`)
 * or Markdown / git-diff CI batch processing.
 *
 * @param {{
 *   siteOrigin?: string,
 *   contentDir?: string,
 *   urlPrefix?: string,
 *   cachePath?: string,
 *   source?: string,
 *   target?: string,
 *   slug?: string,
 *   files?: string[],
 *   latest?: boolean,
 *   all?: boolean,
 *   limit?: number,
 *   dryRun?: boolean,
 *   force?: boolean,
 *   cwd?: string,
 *   userAgent?: string,
 *   timeoutMs?: number,
 *   maxHtmlBytes?: number,
 *   maxRedirects?: number,
 *   allowLocalhostForTest?: boolean,
 *   logger?: { log?: Function, warn?: Function },
 * }} [options]
 */
export async function runWebmentions(options = {}) {
	const cwd = path.resolve(options.cwd || process.cwd());
	const cachePath = path.resolve(cwd, options.cachePath || DEFAULT_CACHE_PATH);
	const dryRun = Boolean(options.dryRun);
	const force = Boolean(options.force);
	const limit = options.limit ?? Infinity;
	const logger = options.logger ?? console;
	const allowLocalhostForTest = options.allowLocalhostForTest === true;

	// Direct single-mention mode: --source <url> --target <url>
	if (options.source || options.target) {
		if (!options.source || !options.target) {
			throw new Error('Both source and target URLs are required in direct mode.');
		}

		const sourceParsed = new URL(options.source);
		if (sourceParsed.protocol !== 'http:' && sourceParsed.protocol !== 'https:') {
			throw new Error(`Invalid source protocol: ${options.source}`);
		}
		const siteOrigin = options.siteOrigin
			? normalizeSiteOrigin(options.siteOrigin)
			: sourceParsed.origin;

		assertSafeHttpUrl(options.target, { siteOrigin, allowLocalhostForTest });

		const cache = loadCache(cachePath);
		const cacheKey = `${sourceParsed.href} -> ${options.target}`;

		if (!force && cache.sent[cacheKey]) {
			logger.log?.(`[send-webmentions] Summary: processed=0, sent=0, cachedSkipped=1, noEndpoint=0, errors=0`);
			return {
				mode: 'direct',
				processedCount: 0,
				sentCount: 0,
				cachedSkipCount: 1,
				noEndpointCount: 0,
				errorCount: 0,
				limitReached: false,
				cacheDirty: false,
				results: [{ targetUrl: options.target, status: 'cached' }],
			};
		}

		let processedCount = 1;
		let sentCount = 0;
		let noEndpointCount = 0;
		let errorCount = 0;
		let cacheDirty = false;
		const results = [];

		let endpointUrl;
		try {
			endpointUrl = await discoverWebmentionEndpoint(options.target, {
				siteOrigin,
				userAgent: options.userAgent,
				timeoutMs: options.timeoutMs,
				maxHtmlBytes: options.maxHtmlBytes,
				maxRedirects: options.maxRedirects,
				allowLocalhostForTest,
			});
		} catch (err) {
			errorCount++;
			logger.warn?.(
				`[send-webmentions] ⚠️  Discovery failed for ${options.target}: ${err.message}`
			);
			results.push({ targetUrl: options.target, status: 'discovery-error', error: err.message });
			logger.log?.(
				`[send-webmentions] Summary: processed=${processedCount}, sent=${sentCount}, cachedSkipped=0, noEndpoint=${noEndpointCount}, errors=${errorCount}`
			);
			return {
				mode: 'direct',
				processedCount,
				sentCount,
				cachedSkipCount: 0,
				noEndpointCount,
				errorCount,
				limitReached: false,
				cacheDirty,
				results,
			};
		}

		if (!endpointUrl) {
			noEndpointCount++;
			logger.log?.(`[send-webmentions]   - ${options.target} (no Webmention endpoint)`);
			results.push({ targetUrl: options.target, status: 'no-endpoint' });
		} else if (dryRun) {
			logger.log?.(
				`[send-webmentions]   ✓ [dry-run] ${options.target} -> endpoint ${endpointUrl}`
			);
			results.push({ targetUrl: options.target, status: 'dry-run', endpointUrl });
		} else {
			try {
				const res = await sendWebmention(endpointUrl, sourceParsed.href, options.target, {
					siteOrigin,
					userAgent: options.userAgent,
					timeoutMs: options.timeoutMs,
					maxRedirects: options.maxRedirects,
					allowLocalhostForTest,
				});
				if (res.ok) {
					sentCount++;
					cache.sent[cacheKey] = {
						source: sourceParsed.href,
						target: options.target,
						endpoint: endpointUrl,
						status: res.status,
						sentAt: new Date().toISOString(),
					};
					cacheDirty = true;
					saveCache(cachePath, cache);
					logger.log?.(
						`[send-webmentions]   ✓ Sent (${res.status}) ${options.target} -> ${endpointUrl}`
					);
					results.push({
						targetUrl: options.target,
						status: 'sent',
						endpointUrl,
						httpStatus: res.status,
					});
				} else {
					errorCount++;
					logger.warn?.(
						`[send-webmentions] ⚠️  POST failed (${res.status} ${res.statusText}) for ${options.target} -> ${endpointUrl}`
					);
					results.push({
						targetUrl: options.target,
						status: 'send-error',
						endpointUrl,
						httpStatus: res.status,
						error: `HTTP ${res.status} ${res.statusText}`,
					});
				}
			} catch (err) {
				errorCount++;
				logger.warn?.(
					`[send-webmentions] ⚠️  POST error for ${options.target} -> ${endpointUrl}: ${err.message}`
				);
				results.push({
					targetUrl: options.target,
					status: 'send-error',
					endpointUrl,
					error: err.message,
				});
			}
		}

		logger.log?.(
			`[send-webmentions] Summary: processed=${processedCount}, sent=${sentCount}, cachedSkipped=0, noEndpoint=${noEndpointCount}, errors=${errorCount}`
		);

		return {
			mode: 'direct',
			processedCount,
			sentCount,
			cachedSkipCount: 0,
			noEndpointCount,
			errorCount,
			limitReached: false,
			cacheDirty,
			results,
		};
	}

	// Markdown / CI mode
	const rawSite = options.siteOrigin || process.env.WEBMENTION_SITE;
	if (!rawSite) {
		throw new Error(
			'Site origin is required. Pass --site <origin> (or set WEBMENTION_SITE).'
		);
	}
	const siteOrigin = normalizeSiteOrigin(rawSite);
	const contentDir = options.contentDir || DEFAULT_CONTENT_DIR;
	const urlPrefix = options.urlPrefix || DEFAULT_URL_PREFIX;

	const targetFiles = resolveTargetFiles({
		cwd,
		contentDir,
		files: options.files,
		slug: options.slug,
		latest: options.latest,
		all: options.all,
	});

	if (targetFiles.length === 0) {
		logger.log?.('[send-webmentions] No Markdown files found to process.');
		return {
			mode: 'markdown',
			files: [],
			processedCount: 0,
			sentCount: 0,
			cachedSkipCount: 0,
			noEndpointCount: 0,
			errorCount: 0,
			limitReached: false,
			cacheDirty: false,
		};
	}

	const cache = loadCache(cachePath);
	let cacheDirty = false;
	let processedCount = 0;
	let sentCount = 0;
	let cachedSkipCount = 0;
	let noEndpointCount = 0;
	let errorCount = 0;
	let limitReached = false;
	const fileSummaries = [];

	for (const filePath of targetFiles) {
		if (processedCount >= limit) {
			limitReached = true;
			break;
		}

		const remaining = limit === Infinity ? Infinity : limit - processedCount;
		const fileResult = await processMarkdownFile(filePath, {
			siteOrigin,
			contentDir: path.resolve(cwd, contentDir),
			urlPrefix,
			cache,
			dryRun,
			force,
			limit: remaining,
			userAgent: options.userAgent,
			timeoutMs: options.timeoutMs,
			maxHtmlBytes: options.maxHtmlBytes,
			maxRedirects: options.maxRedirects,
			allowLocalhostForTest,
			logger,
		});

		fileSummaries.push(fileResult);
		processedCount += fileResult.processedCount;
		sentCount += fileResult.sentCount;
		cachedSkipCount += fileResult.cachedSkipCount;
		noEndpointCount += fileResult.noEndpointCount;
		errorCount += fileResult.errorCount;
		if (fileResult.cacheDirty) cacheDirty = true;
		if (fileResult.limitReached || processedCount >= limit) {
			limitReached = true;
		}
	}

	if (!dryRun && cacheDirty) {
		saveCache(cachePath, cache);
	}

	logger.log?.(
		`[send-webmentions] Summary: processed=${processedCount}, sent=${sentCount}, cachedSkipped=${cachedSkipCount}, noEndpoint=${noEndpointCount}, errors=${errorCount}${limitReached ? ` (limit=${limit} reached)` : ''}`
	);

	return {
		mode: 'markdown',
		files: fileSummaries,
		processedCount,
		sentCount,
		cachedSkipCount,
		noEndpointCount,
		errorCount,
		limitReached,
		cacheDirty,
	};
}
