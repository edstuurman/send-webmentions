#!/usr/bin/env node
/**
 * send-webmentions CLI
 *
 * Zero-dependency W3C Webmention dispatcher for static sites and CI pipelines.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	DEFAULT_CACHE_PATH,
	DEFAULT_CONTENT_DIR,
	DEFAULT_URL_PREFIX,
	DEFAULT_USER_AGENT,
	runWebmentions,
} from '../src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgPath = path.resolve(__dirname, '..', 'package.json');

function readPackageVersion() {
	try {
		const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
		return pkg.version || '1.0.0';
	} catch {
		return '1.0.0';
	}
}

function parsePositiveInt(raw, flagName) {
	if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
		throw new Error(`${flagName} must be a positive integer (received: ${raw})`);
	}
	return Number(raw);
}

function loadOptionalConfig(configPath) {
	const resolved = configPath
		? path.resolve(process.cwd(), configPath)
		: path.resolve(process.cwd(), 'webmentions.config.json');

	if (!fs.existsSync(resolved)) {
		if (configPath) {
			throw new Error(`Config file not found: ${configPath}`);
		}
		return {};
	}

	try {
		const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
		return parsed && typeof parsed === 'object' ? parsed : {};
	} catch (err) {
		throw new Error(`Failed to parse config file ${resolved}: ${err.message}`);
	}
}

function takeFlagValue(argv, index, flagName) {
	if (index + 1 >= argv.length || argv[index + 1].startsWith('--')) {
		throw new Error(`Missing value for ${flagName}`);
	}
	return argv[index + 1].trim();
}

function parseCliArgs(argv) {
	const opts = {
		siteOrigin: undefined,
		contentDir: undefined,
		urlPrefix: undefined,
		cachePath: undefined,
		userAgent: undefined,
		configPath: undefined,
		source: undefined,
		target: undefined,
		slug: undefined,
		latest: false,
		all: false,
		limit: undefined,
		dryRun: false,
		force: false,
		strict: false,
		help: false,
		version: false,
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];

		if (arg === '--dry-run') opts.dryRun = true;
		else if (arg === '--latest') opts.latest = true;
		else if (arg === '--all') opts.all = true;
		else if (arg === '--force') opts.force = true;
		else if (arg === '--strict') opts.strict = true;
		else if (arg === '--help' || arg === '-h') opts.help = true;
		else if (arg === '--version' || arg === '-V') opts.version = true;
		else if (arg.startsWith('--site=')) opts.siteOrigin = arg.slice('--site='.length).trim();
		else if (arg === '--site') opts.siteOrigin = takeFlagValue(argv, i++, '--site');
		else if (arg.startsWith('--content-dir='))
			opts.contentDir = arg.slice('--content-dir='.length).trim();
		else if (arg === '--content-dir')
			opts.contentDir = takeFlagValue(argv, i++, '--content-dir');
		else if (arg.startsWith('--url-prefix='))
			opts.urlPrefix = arg.slice('--url-prefix='.length).trim();
		else if (arg === '--url-prefix')
			opts.urlPrefix = takeFlagValue(argv, i++, '--url-prefix');
		else if (arg.startsWith('--cache=')) opts.cachePath = arg.slice('--cache='.length).trim();
		else if (arg === '--cache') opts.cachePath = takeFlagValue(argv, i++, '--cache');
		else if (arg.startsWith('--user-agent='))
			opts.userAgent = arg.slice('--user-agent='.length).trim();
		else if (arg === '--user-agent')
			opts.userAgent = takeFlagValue(argv, i++, '--user-agent');
		else if (arg.startsWith('--config='))
			opts.configPath = arg.slice('--config='.length).trim();
		else if (arg === '--config') opts.configPath = takeFlagValue(argv, i++, '--config');
		else if (arg.startsWith('--source=')) opts.source = arg.slice('--source='.length).trim();
		else if (arg === '--source') opts.source = takeFlagValue(argv, i++, '--source');
		else if (arg.startsWith('--target=')) opts.target = arg.slice('--target='.length).trim();
		else if (arg === '--target') opts.target = takeFlagValue(argv, i++, '--target');
		else if (arg.startsWith('--slug=')) opts.slug = arg.slice('--slug='.length).trim();
		else if (arg === '--slug') opts.slug = takeFlagValue(argv, i++, '--slug');
		else if (arg.startsWith('--limit='))
			opts.limit = parsePositiveInt(arg.slice('--limit='.length), '--limit');
		else if (arg === '--limit') opts.limit = parsePositiveInt(takeFlagValue(argv, i++, '--limit'), '--limit');
		else if (arg.startsWith('-')) {
			throw new Error(`Unknown option: ${arg}`);
		} else if (!opts.slug) {
			opts.slug = arg.trim();
		} else {
			throw new Error(`Unexpected positional argument: ${arg}`);
		}
	}

	return opts;
}

function printHelp() {
	console.log(
		[
			'Usage: send-webmentions [options] [slug|file]',
			'',
			'Zero-dependency W3C Webmention CLI & library for static sites.',
			'',
			'Site & Path Options:',
			'  --site <origin>         Canonical site origin (env: WEBMENTION_SITE)',
			`  --content-dir <dir>     Markdown content directory (env: WEBMENTION_CONTENT_DIR, default: "${DEFAULT_CONTENT_DIR}")`,
			`  --url-prefix <path>     URL path prefix for posts (env: WEBMENTION_URL_PREFIX, default: "${DEFAULT_URL_PREFIX}")`,
			`  --cache <path>          Sent-mentions cache file (env: WEBMENTION_CACHE, default: "${DEFAULT_CACHE_PATH}")`,
			'  --user-agent <ua>       Custom User-Agent header (env: WEBMENTION_USER_AGENT)',
			'  --config <path>         Path to JSON config file (default: ./webmentions.config.json if present)',
			'',
			'Selection Modes:',
			'  (default)               CI auto-detect: added/modified Markdown files in HEAD via git diff-tree',
			'  --source <url>          Direct single-mention source URL (requires --target)',
			'  --target <url>          Direct single-mention target URL (requires --source)',
			'  --slug <slug|file>      Process a specific post slug or file path',
			'  --latest                Process the newest Markdown file in --content-dir',
			'  --all                   Process all Markdown files in --content-dir',
			'',
			'Execution Options:',
			'  --limit <n>             Cap total outbound discoveries/pings',
			'  --dry-run               Discover endpoints without POSTing or writing cache',
			'  --force                 Ignore cached sent pairs and re-send',
			'  --strict                Exit 1 if any discovery or POST error occurs',
			'  --version, -V           Print package version',
			'  -h, --help              Show this help message',
			'',
			'Examples:',
			'  send-webmentions --site https://example.com --dry-run',
			'  send-webmentions --site https://example.com --all --limit 25',
			'  send-webmentions --source https://example.com/blog/hello/ --target https://other.example/post',
		].join('\n')
	);
}

async function main() {
	let cli;
	try {
		cli = parseCliArgs(process.argv.slice(2));
	} catch (err) {
		console.error(`[send-webmentions] ❌ ${err.message}`);
		process.exit(1);
	}

	if (cli.help) {
		printHelp();
		process.exit(0);
	}

	if (cli.version) {
		console.log(readPackageVersion());
		process.exit(0);
	}

	let fileConfig = {};
	try {
		fileConfig = loadOptionalConfig(cli.configPath);
	} catch (err) {
		console.error(`[send-webmentions] ❌ ${err.message}`);
		process.exit(1);
	}

	const siteOrigin = cli.siteOrigin || process.env.WEBMENTION_SITE || fileConfig.site || fileConfig.siteOrigin;
	const contentDir =
		cli.contentDir ||
		process.env.WEBMENTION_CONTENT_DIR ||
		fileConfig.contentDir ||
		DEFAULT_CONTENT_DIR;
	const urlPrefix =
		cli.urlPrefix ||
		process.env.WEBMENTION_URL_PREFIX ||
		fileConfig.urlPrefix ||
		DEFAULT_URL_PREFIX;
	const cachePath =
		cli.cachePath ||
		process.env.WEBMENTION_CACHE ||
		fileConfig.cache ||
		fileConfig.cachePath ||
		DEFAULT_CACHE_PATH;
	const userAgent =
		cli.userAgent ||
		process.env.WEBMENTION_USER_AGENT ||
		fileConfig.userAgent ||
		DEFAULT_USER_AGENT;

	const summary = await runWebmentions({
		siteOrigin,
		contentDir,
		urlPrefix,
		cachePath,
		userAgent,
		source: cli.source,
		target: cli.target,
		slug: cli.slug,
		latest: cli.latest,
		all: cli.all,
		limit: cli.limit ?? fileConfig.limit,
		dryRun: cli.dryRun,
		force: cli.force,
	});

	if (cli.strict && summary.errorCount > 0) {
		process.exit(1);
	}
}

main().catch((err) => {
	console.error(`[send-webmentions] ❌ ${err.message}`);
	process.exit(1);
});
