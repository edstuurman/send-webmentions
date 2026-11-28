export const DEFAULT_USER_AGENT: string;
export const DEFAULT_CONTENT_DIR: string;
export const DEFAULT_URL_PREFIX: string;
export const DEFAULT_CACHE_PATH: string;
export const DEFAULT_TIMEOUT_MS: number;
export const MAX_HTML_BYTES: number;
export const DEFAULT_MAX_REDIRECTS: number;
export const IGNORED_EXTENSIONS: Set<string>;

export interface CacheEntry {
  source: string;
  target: string;
  endpoint: string;
  status: number;
  sentAt: string;
}

export interface WebmentionCache {
  version: number;
  sent: Record<string, CacheEntry>;
}

export interface InternalHostOptions {
  allowLocalhostForTest?: boolean;
}

export interface ExtractUrlsOptions {
  siteOrigin?: string;
  allowLocalhostForTest?: boolean;
}

export interface NetworkOptions {
  siteOrigin?: string;
  userAgent?: string;
  timeoutMs?: number;
  maxHtmlBytes?: number;
  maxRedirects?: number;
  allowLocalhostForTest?: boolean;
}

export interface SendWebmentionResult {
  ok: boolean;
  status: number;
  statusText: string;
}

export interface Logger {
  log?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
}

export interface UrlOutcome {
  targetUrl: string;
  status: 'sent' | 'dry-run' | 'cached' | 'no-endpoint' | 'discovery-error' | 'send-error';
  endpointUrl?: string;
  httpStatus?: number;
  error?: string;
}

export interface ProcessMarkdownOptions extends NetworkOptions {
  siteOrigin: string;
  contentDir?: string;
  urlPrefix?: string;
  sourceUrl?: string;
  cache?: WebmentionCache;
  dryRun?: boolean;
  force?: boolean;
  limit?: number;
  logger?: Logger;
}

export interface ProcessMarkdownResult {
  filePath: string;
  slug: string;
  sourceUrl: string;
  extractedCount: number;
  processedCount: number;
  sentCount: number;
  cachedSkipCount: number;
  noEndpointCount: number;
  errorCount: number;
  limitReached: boolean;
  cacheDirty: boolean;
  results: UrlOutcome[];
}

export interface RunWebmentionsOptions extends NetworkOptions {
  siteOrigin?: string;
  contentDir?: string;
  urlPrefix?: string;
  cachePath?: string;
  source?: string;
  target?: string;
  slug?: string;
  files?: string[];
  latest?: boolean;
  all?: boolean;
  limit?: number;
  dryRun?: boolean;
  force?: boolean;
  cwd?: string;
  logger?: Logger;
}

export interface RunWebmentionsResult {
  mode: 'direct' | 'markdown';
  files?: ProcessMarkdownResult[];
  results?: UrlOutcome[];
  processedCount: number;
  sentCount: number;
  cachedSkipCount: number;
  noEndpointCount: number;
  errorCount: number;
  limitReached: boolean;
  cacheDirty: boolean;
}

export function normalizeSiteOrigin(siteOrigin: string): string;

export function isInternalHost(
  hostname: string,
  siteOrigin?: string,
  options?: InternalHostOptions
): boolean;

export function extractExternalUrls(
  rawMarkdown: string,
  siteOriginOrOptions?: string | ExtractUrlsOptions
): string[];

export function discoverWebmentionEndpoint(
  targetUrl: string,
  options?: NetworkOptions
): Promise<string | null>;

export function sendWebmention(
  endpointUrl: string,
  sourceUrl: string,
  targetUrl: string,
  options?: Omit<NetworkOptions, 'maxHtmlBytes'>
): Promise<SendWebmentionResult>;

export function loadCache(cachePath?: string): WebmentionCache;

export function saveCache(cachePath: string, cache: WebmentionCache): void;

export function processMarkdownFile(
  filePath: string,
  options: ProcessMarkdownOptions
): Promise<ProcessMarkdownResult>;

export function runWebmentions(
  options?: RunWebmentionsOptions
): Promise<RunWebmentionsResult>;
