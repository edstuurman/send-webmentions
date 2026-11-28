import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import {
	extractExternalUrls,
	discoverWebmentionEndpoint,
	sendWebmention,
	isInternalHost,
	loadCache,
	saveCache,
	processMarkdownFile,
	runWebmentions,
} from '../src/index.js';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const binPath = path.resolve(__dirname, '..', 'bin', 'send-webmentions.mjs');

/**
 * Start an ephemeral HTTP server on 127.0.0.1 and return its origin + close helper.
 * @param {http.RequestListener} handler
 */
async function startTestServer(handler) {
	const server = http.createServer(handler);
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	const origin = `http://127.0.0.1:${address.port}`;
	return {
		origin,
		close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
	};
}

test('isInternalHost blocks SSRF ranges, loopback, IPv6 ULA/link-local, and siteOrigin', () => {
	const site = 'https://example.com';

	// Loopback & unspecified
	assert.equal(isInternalHost('localhost', site), true);
	assert.equal(isInternalHost('sub.localhost', site), true);
	assert.equal(isInternalHost('127.0.0.1', site), true);
	assert.equal(isInternalHost('127.0.1.1', site), true);
	assert.equal(isInternalHost('0.0.0.0', site), true);
	assert.equal(isInternalHost('::1', site), true);
	assert.equal(isInternalHost('[::1]', site), true);

	// RFC1918 & link-local IPv4
	assert.equal(isInternalHost('10.0.0.5', site), true);
	assert.equal(isInternalHost('192.168.1.1', site), true);
	assert.equal(isInternalHost('172.16.0.1', site), true);
	assert.equal(isInternalHost('172.31.255.254', site), true);
	assert.equal(isInternalHost('169.254.169.254', site), true);

	// IPv6 ULA, link-local, and IPv4-mapped loopback
	assert.equal(isInternalHost('fe80::1', site), true);
	assert.equal(isInternalHost('[fe80::1%eth0]', site), true);
	assert.equal(isInternalHost('fc00::1', site), true);
	assert.equal(isInternalHost('fd12:3456:789a::1', site), true);
	assert.equal(isInternalHost('[::ffff:7f00:1]', site), true);
	assert.equal(isInternalHost('::ffff:10.0.0.1', site), true);

	// Internal DNS suffixes
	assert.equal(isInternalHost('nas.local', site), true);
	assert.equal(isInternalHost('metadata.internal', site), true);

	// Same-origin & subdomains of siteOrigin
	assert.equal(isInternalHost('example.com', site), true);
	assert.equal(isInternalHost('www.example.com', site), true);
	assert.equal(isInternalHost('blog.example.com', site), true);

	// Public hosts should be allowed
	assert.equal(isInternalHost('indieweb.org', site), false);
	assert.equal(isInternalHost('notexample.com', site), false);
	assert.equal(isInternalHost('172.32.0.1', site), false);
	assert.equal(isInternalHost('8.8.8.8', site), false);

	// allowLocalhostForTest allows loopback only while still blocking RFC1918
	assert.equal(isInternalHost('127.0.0.1', site, { allowLocalhostForTest: true }), false);
	assert.equal(isInternalHost('10.0.0.5', site, { allowLocalhostForTest: true }), true);
	assert.equal(isInternalHost('192.168.1.1', site, { allowLocalhostForTest: true }), true);
});

test('extractExternalUrls strips frontmatter, code, images, punctuation, assets, and internal hosts', () => {
	const markdown = [
		'---',
		'title: Test Post',
		'canonical: https://ignored-frontmatter.example/post',
		'---',
		'',
		'Check out [IndieWeb](https://indieweb.org/Webmention "Title") and <https://www.w3.org/TR/webmention/>.',
		'',
		'Internal links should be skipped: [home](https://example.com/about/) and https://blog.example.com/feed.',
		'Localhost too: http://localhost:4321/preview and http://192.168.1.10/admin.',
		'',
		'Images must be ignored: ![alt](https://cdn.other.example/photo.png) and ![ref][imgref].',
		'Static assets in links are ignored: [pic](https://other.example/diagram.webp).',
		'',
		'Bare URL with punctuation: https://aaronparecki.com/2018/06/30/11/your-first-webmention, and (https://microformats.org/wiki/h-entry).',
		'',
		'Inline code `https://inline-code.example/ignore` must be stripped.',
		'',
		'```js',
		'const url = "https://fenced-code.example/ignore";',
		'```',
		'',
		'<a href="https://html-anchor.example/article">HTML Anchor</a>',
		'',
		'[reflink]: https://ref-def.example/spec',
		'[imgref]: https://images.example/ignored.jpg',
	].join('\n');

	const urls = extractExternalUrls(markdown, { siteOrigin: 'https://example.com' });

	assert.deepEqual(urls, [
		'https://indieweb.org/Webmention',
		'https://ref-def.example/spec',
		'https://www.w3.org/TR/webmention/',
		'https://html-anchor.example/article',
		'https://aaronparecki.com/2018/06/30/11/your-first-webmention',
		'https://microformats.org/wiki/h-entry',
	]);
});

test('discoverWebmentionEndpoint prioritizes HTTP Link header over HTML tags', async () => {
	const server = await startTestServer((req, res) => {
		if (req.url === '/post') {
			res.writeHead(200, {
				'Content-Type': 'text/html; charset=utf-8',
				Link: '</header-wm>; rel="webmention", <https://other.example/rel>; rel="canonical"',
			});
			res.end('<html><head><link rel="webmention" href="/html-wm"></head><body></body></html>');
			return;
		}
		res.writeHead(404);
		res.end();
	});

	try {
		const endpoint = await discoverWebmentionEndpoint(`${server.origin}/post`, {
			siteOrigin: 'https://sender.example',
			allowLocalhostForTest: true,
		});
		assert.equal(endpoint, `${server.origin}/header-wm`);
	} finally {
		await server.close();
	}
});

test('discoverWebmentionEndpoint discovers <link> and <a> in document order and resolves relative URLs', async () => {
	const server = await startTestServer((req, res) => {
		if (req.url === '/with-link') {
			res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
			res.end(`
				<!doctype html>
				<html>
					<head>
						<!-- <link rel="webmention" href="/commented-out"> -->
						<link rel="alternate webmention" href="../wm/receive?v=1&amp;ok=1">
					</head>
					<body><a rel="webmention" href="/body-anchor">WM</a></body>
				</html>
			`);
			return;
		}
		if (req.url === '/with-anchor') {
			res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
			res.end('<html><body><a href="/anchor-wm" rel="https://webmention.org/">Send</a></body></html>');
			return;
		}
		res.writeHead(404);
		res.end();
	});

	try {
		const linkEndpoint = await discoverWebmentionEndpoint(`${server.origin}/blog/with-link`.replace('/blog/', '/'), {
			siteOrigin: 'https://sender.example',
			allowLocalhostForTest: true,
		});
		assert.equal(linkEndpoint, `${server.origin}/wm/receive?v=1&ok=1`);

		const anchorEndpoint = await discoverWebmentionEndpoint(`${server.origin}/with-anchor`, {
			siteOrigin: 'https://sender.example',
			allowLocalhostForTest: true,
		});
		assert.equal(anchorEndpoint, `${server.origin}/anchor-wm`);
	} finally {
		await server.close();
	}
});

test('discoverWebmentionEndpoint and sendWebmention block redirects to internal SSRF targets', async () => {
	const server = await startTestServer((req, res) => {
		if (req.url === '/redirect-ssrf') {
			res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
			res.end();
			return;
		}
		res.writeHead(200);
		res.end('ok');
	});

	try {
		await assert.rejects(
			() =>
				discoverWebmentionEndpoint(`${server.origin}/redirect-ssrf`, {
					siteOrigin: 'https://sender.example',
					allowLocalhostForTest: true,
				}),
			/Blocked internal\/SSRF URL/
		);

		await assert.rejects(
			() =>
				sendWebmention(
					`${server.origin}/redirect-ssrf`,
					'https://sender.example/blog/post/',
					`${server.origin}/target`,
					{
						siteOrigin: 'https://sender.example',
						allowLocalhostForTest: true,
					}
				),
			/Blocked internal\/SSRF URL/
		);
	} finally {
		await server.close();
	}
});

test('sendWebmention sends x-www-form-urlencoded source and target payload', async () => {
	let receivedMethod = '';
	let receivedContentType = '';
	let receivedBody = '';

	const server = await startTestServer((req, res) => {
		if (req.url === '/webmention') {
			receivedMethod = req.method || '';
			receivedContentType = req.headers['content-type'] || '';
			const chunks = [];
			req.on('data', (chunk) => chunks.push(chunk));
			req.on('end', () => {
				receivedBody = Buffer.concat(chunks).toString('utf8');
				res.writeHead(202, { 'Content-Type': 'application/json' });
				res.end('{"status":"queued"}');
			});
			return;
		}
		res.writeHead(404);
		res.end();
	});

	try {
		const source = 'https://sender.example/blog/my-post/';
		const target = `${server.origin}/article`;
		const result = await sendWebmention(`${server.origin}/webmention`, source, target, {
			siteOrigin: 'https://sender.example',
			allowLocalhostForTest: true,
		});

		assert.equal(result.ok, true);
		assert.equal(result.status, 202);
		assert.equal(receivedMethod, 'POST');
		assert.match(receivedContentType, /^application\/x-www-form-urlencoded/);

		const params = new URLSearchParams(receivedBody);
		assert.equal(params.get('source'), source);
		assert.equal(params.get('target'), target);
	} finally {
		await server.close();
	}
});

test('runWebmentions honors --dry-run (no POST, no cache write) and skips cached entries on repeat runs', async () => {
	let postHits = 0;
	const server = await startTestServer((req, res) => {
		if (req.url === '/target-article') {
			res.writeHead(200, {
				'Content-Type': 'text/html; charset=utf-8',
				Link: '</wm-endpoint>; rel="webmention"',
			});
			res.end('<html><body>Target article</body></html>');
			return;
		}
		if (req.url === '/wm-endpoint' && req.method === 'POST') {
			postHits++;
			res.writeHead(201);
			res.end('Accepted');
			return;
		}
		res.writeHead(404);
		res.end();
	});

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-webmentions-test-'));
	const contentDir = path.join(tmpDir, 'posts');
	const cachePath = path.join(tmpDir, '.cache', 'sent.json');
	fs.mkdirSync(contentDir, { recursive: true });
	fs.writeFileSync(
		path.join(contentDir, 'hello-world.md'),
		`---\ntitle: Hello\n---\nLinking to [Target](${server.origin}/target-article).\n`,
		'utf8'
	);

	const silentLogger = { log: () => {}, warn: () => {} };

	try {
		// 1. Dry-run: discovers endpoint, sends 0 POSTs, writes no cache
		const drySummary = await runWebmentions({
			cwd: tmpDir,
			siteOrigin: 'https://sender.example',
			contentDir: 'posts',
			urlPrefix: '/blog/',
			cachePath,
			all: true,
			dryRun: true,
			allowLocalhostForTest: true,
			logger: silentLogger,
		});

		assert.equal(drySummary.processedCount, 1);
		assert.equal(drySummary.sentCount, 0);
		assert.equal(postHits, 0);
		assert.equal(fs.existsSync(cachePath), false);

		// 2. Live run: sends 1 POST and persists cache
		const liveSummary = await runWebmentions({
			cwd: tmpDir,
			siteOrigin: 'https://sender.example',
			contentDir: 'posts',
			urlPrefix: '/blog/',
			cachePath,
			all: true,
			dryRun: false,
			allowLocalhostForTest: true,
			logger: silentLogger,
		});

		assert.equal(liveSummary.processedCount, 1);
		assert.equal(liveSummary.sentCount, 1);
		assert.equal(postHits, 1);
		assert.equal(fs.existsSync(cachePath), true);

		const savedCache = loadCache(cachePath);
		const key = `https://sender.example/blog/hello-world/ -> ${server.origin}/target-article`;
		assert.equal(savedCache.sent[key]?.status, 201);

		// 3. Repeat run: skips cached pair, sends 0 POSTs
		const repeatSummary = await runWebmentions({
			cwd: tmpDir,
			siteOrigin: 'https://sender.example',
			contentDir: 'posts',
			urlPrefix: '/blog/',
			cachePath,
			all: true,
			allowLocalhostForTest: true,
			logger: silentLogger,
		});

		assert.equal(repeatSummary.processedCount, 0);
		assert.equal(repeatSummary.cachedSkipCount, 1);
		assert.equal(postHits, 1);
	} finally {
		await server.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('loadCache/saveCache and processMarkdownFile work directly', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-webmentions-cache-'));
	const cachePath = path.join(tmpDir, 'nested', 'cache.json');
	const postPath = path.join(tmpDir, 'sample.md');
	fs.writeFileSync(postPath, 'No external links here.', 'utf8');

	try {
		const initial = loadCache(cachePath);
		assert.deepEqual(initial, { version: 1, sent: {} });

		saveCache(cachePath, {
			version: 1,
			sent: {
				'a -> b': {
					source: 'a',
					target: 'b',
					endpoint: 'c',
					status: 200,
					sentAt: '2026-01-01T00:00:00.000Z',
				},
			},
		});
		const reloaded = loadCache(cachePath);
		assert.equal(reloaded.sent['a -> b'].status, 200);

		const res = await processMarkdownFile(postPath, {
			siteOrigin: 'https://sender.example',
			logger: { log: () => {}, warn: () => {} },
		});
		assert.equal(res.extractedCount, 0);
		assert.equal(res.sourceUrl, 'https://sender.example/blog/sample/');
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('CLI --help and --version exit cleanly with expected output', async () => {
	const helpRes = await execFileAsync(process.execPath, [binPath, '--help']);
	assert.match(helpRes.stdout, /Usage: send-webmentions/);
	assert.match(helpRes.stdout, /--site <origin>/);
	assert.match(helpRes.stdout, /--source <url>/);

	const versionRes = await execFileAsync(process.execPath, [binPath, '--version']);
	assert.match(versionRes.stdout.trim(), /^\d+\.\d+\.\d+/);
});
