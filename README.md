# send-webmentions

Zero-dependency [W3C Webmention](https://www.w3.org/TR/webmention/) CLI and Node.js library for static sites (**Astro**, **Hugo**, **Eleventy / 11ty**, or any Markdown-based site).

Extracts external outbound links from Markdown/MDX files (or accepts direct `--source` / `--target` pairs), discovers Webmention endpoints per W3C Section 3.1.2, blocks SSRF across every redirect hop, and caches sent mentions idempotently.

## Features

- **Zero dependencies**: Uses only Node.js built-ins (`node:fs`, `node:path`, `node:child_process`, `node:url`) and native `fetch` (Node 18+).
- **W3C Webmention compliant**:
  - Checks HTTP `Link` headers first (`HEAD`, then `GET`), taking precedence over HTML `<link>` and `<a>` elements in document order.
  - Supports `rel="webmention"`, `http://webmention.org/`, and `https://webmention.org/`.
  - Resolves relative endpoint URLs against the final response URL.
  - Sends `application/x-www-form-urlencoded` `POST` notifications (`source` + `target`).
- **SSRF & resource hardening**:
  - Blocks loopback (`localhost`, `127.0.0.0/8`, `::1`), RFC 1918 private networks (`10/8`, `172.16/12`, `192.168/16`), link-local (`169.254/16`, `fe80::/10`), IPv6 ULA (`fc00::/7`), `.local`/`.internal` suffixes, and same-origin links matching `--site`.
  - Manually follows redirects (`redirect: 'manual'`) and re-validates SSRF rules on every redirect hop.
  - Enforces a 256 KB streaming cap when reading HTML responses and a 7-second request timeout.
- **CI-ready**:
  - Auto-detects added/modified Markdown files in `HEAD` via `git diff-tree`, with `--latest`, `--all`, `--slug`, `--limit`, `--dry-run`, `--force`, and `--strict` flags.
  - Tracks sent `(source, target)` pairs in `.cache/webmentions-sent.json` to avoid duplicate pings.

## Installation

```bash
npm install --save-dev send-webmentions
```

Or run directly with `npx`:

```bash
npx send-webmentions --site https://example.com --dry-run
```

## CLI Usage

### CI auto-detect mode (default)

Detects added or modified `.md`/`.mdx` files in `HEAD` via `git diff-tree` (falling back to `--latest` if no changed Markdown files are detected):

```bash
send-webmentions --site https://example.com
```

### Direct single-mention mode

Ping a specific target URL from a specific source URL without reading Markdown files:

```bash
send-webmentions \
  --source https://example.com/blog/my-post/ \
  --target https://other.example/article
```

### Static site framework examples

```bash
# Astro (default: --content-dir src/content/blog --url-prefix /blog/)
send-webmentions --site https://example.com --all

# Hugo
send-webmentions --site https://example.com --content-dir content/posts --url-prefix /posts/

# Eleventy (11ty)
send-webmentions --site https://example.com --content-dir src/posts --url-prefix /posts/

# Single post by slug or file path, dry run
send-webmentions --site https://example.com --slug 2026-01-15-hello-world --dry-run
```

### Optional config file (`webmentions.config.json`)

If `webmentions.config.json` exists in your working directory (or you pass `--config <path>`), options are loaded automatically with precedence **CLI flags > environment variables > config file > defaults**:

```json
{
  "site": "https://example.com",
  "contentDir": "src/content/blog",
  "urlPrefix": "/blog/",
  "cache": ".cache/webmentions-sent.json"
}
```

## CLI Options & Environment Variables

| Flag | Environment Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `--site <origin>` | `WEBMENTION_SITE` | — | Canonical site origin (required for Markdown mode) |
| `--content-dir <dir>` | `WEBMENTION_CONTENT_DIR` | `src/content/blog` | Directory containing Markdown/MDX files |
| `--url-prefix <path>` | `WEBMENTION_URL_PREFIX` | `/blog/` | URL path prefix used to construct source URLs |
| `--cache <path>` | `WEBMENTION_CACHE` | `.cache/webmentions-sent.json` | Sent-mentions JSON cache path |
| `--user-agent <ua>` | `WEBMENTION_USER_AGENT` | `send-webmentions/1.0 (+https://github.com/edstuurman/send-webmentions)` | Custom HTTP `User-Agent` header |
| `--config <path>` | — | `./webmentions.config.json` | Path to optional JSON config file |
| `--source <url>` | — | — | Direct single-mention source URL (requires `--target`) |
| `--target <url>` | — | — | Direct single-mention target URL (requires `--source`) |
| `--slug <slug\|file>` | — | — | Process a specific slug or Markdown file path |
| `--latest` | — | `false` | Process the newest Markdown file in `--content-dir` |
| `--all` | — | `false` | Process all Markdown files in `--content-dir` |
| `--limit <n>` | — | `Infinity` | Cap total outbound discoveries/pings per run |
| `--dry-run` | — | `false` | Discover endpoints without POSTing or writing cache |
| `--force` | — | `false` | Ignore cached sent pairs and re-send |
| `--strict` | — | `false` | Exit `1` if any discovery or POST error occurs |
| `--version`, `-V` | — | — | Print package version |
| `--help`, `-h` | — | — | Show CLI help |

## Programmatic API (ESM + TypeScript)

```js
import {
  extractExternalUrls,
  discoverWebmentionEndpoint,
  sendWebmention,
  isInternalHost,
  processMarkdownFile,
  loadCache,
  saveCache,
  runWebmentions,
} from 'send-webmentions';

// 1. Extract external URLs from Markdown
const urls = extractExternalUrls(markdownString, {
  siteOrigin: 'https://example.com',
});

// 2. Discover a target's Webmention endpoint
const endpoint = await discoverWebmentionEndpoint('https://other.example/post', {
  siteOrigin: 'https://example.com',
});

// 3. Send a Webmention notification
if (endpoint) {
  const res = await sendWebmention(
    endpoint,
    'https://example.com/blog/my-post/',
    'https://other.example/post'
  );
  console.log(res.ok, res.status);
}

// 4. Or run the full workflow programmatically
const summary = await runWebmentions({
  siteOrigin: 'https://example.com',
  contentDir: 'src/content/blog',
  urlPrefix: '/blog/',
  latest: true,
  dryRun: false,
});
```

Full TypeScript declarations are bundled at `src/index.d.ts`.

## GitHub Actions Example

Run after your static site deployment succeeds so targets can verify backlinks immediately:

```yaml
name: Send Webmentions

on:
  push:
    branches: [main]

jobs:
  webmentions:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 2

      - uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Restore webmention cache
        uses: actions/cache@v4
        with:
          path: .cache/webmentions-sent.json
          key: webmentions-${{ github.sha }}
          restore-keys: webmentions-

      - name: Dispatch webmentions for changed posts
        run: npx send-webmentions --site https://example.com
```

## Background

Extracted and generalized from the static publishing pipeline built for [stuurman.com](https://www.stuurman.com).

## License

[MIT](LICENSE) © 2026 Edouard Stuurman
