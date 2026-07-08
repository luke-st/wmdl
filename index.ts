import { parseArgs } from "node:util";
import { mkdir, unlink, stat } from "node:fs/promises";
import { join, dirname } from "node:path";

// Color utilities using ANSI escape codes
const colors = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  green: "\x1b[32m",
  cyan: "\x1b[36m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  gray: "\x1b[90m",
  magenta: "\x1b[35m",
};

export interface CrawledFile {
  pageid: number;
  title: string;
  url: string;
  size: number;
  sha1: string;
  relativePath: string;
}

export interface CrawlState {
  visitedCategories: Set<string>;
  discoveredFiles: Map<string, CrawledFile>; // key: sha1 or url, value: CrawledFile
  apiEndpoint: string;
  maxDepth: number;
  flat: boolean;
}

// Rate Limiter to space requests and keep under a requests-per-minute threshold
export class RateLimiter {
  private minIntervalMs: number;
  private nextAllowedTime = 0;
  public isRateLimited = false;
  private retryAfter: Date | null = null;

  constructor(requestsPerMinute: number) {
    this.minIntervalMs = 60000 / requestsPerMinute;
  }

  async throttle() {
    const now = Date.now();

    // If rate limited, ensure nextAllowedTime starts after the cool-down
    if (this.isRateLimited && this.retryAfter) {
      const retryTime = this.retryAfter.getTime();
      if (now < retryTime) {
        this.nextAllowedTime = Math.max(this.nextAllowedTime, retryTime);
      }
    }

    const allowedTime = Math.max(now, this.nextAllowedTime);
    this.nextAllowedTime = allowedTime + this.minIntervalMs;

    const waitTime = allowedTime - now;
    if (waitTime > 0) {
      const jitter = Math.floor(Math.random() * 50); // 0-50ms random jitter
      await new Promise((resolve) => setTimeout(resolve, waitTime + jitter));
    }
  }

  async applyRetryAfter(retryAfterSeconds: number) {
    const newRetryAfter = new Date(Date.now() + retryAfterSeconds * 1000);
    if (this.retryAfter && newRetryAfter <= this.retryAfter) return;

    this.isRateLimited = true;
    this.retryAfter = newRetryAfter;

    setTimeout(() => {
      this.isRateLimited = false;
      this.retryAfter = null;
    }, retryAfterSeconds * 1000);
  }

  retryAfterMs() {
    if (this.retryAfter) {
      return Math.max(0, this.retryAfter.getTime() - Date.now());
    }
    return 0;
  }
}

let globalRateLimiter: RateLimiter | null = null;
let globalContactEmail = "";
let lastRenderedLinesCount = 0;
let globalServerErrorText = "";

function getUserAgent(): string {
  const contactStr = globalContactEmail ? `; ${globalContactEmail}` : "";
  return `wmdl/1.0 (https://github.com/lukestephenson/wmdl${contactStr}) Bun/${Bun.version}`;
}

export function sanitizeName(name: string): string {
  // Remove Category: or File: prefixes case-insensitively
  const clean = name.replace(/^(Category|File):/i, "");
  // Replace invalid filesystem characters with underscores
  return clean.replace(/[\/\\:*?"<>|]/g, "_").trim();
}

export function formatBytes(bytes: number, decimals = 2): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + " " + sizes[i];
}

// General fetch function with retries and exponential backoff
export async function fetchWithRetry(
  url: string,
  options: RequestInit = {},
  retries = 5,
  baseDelay = 1000
): Promise<Response> {
  let attempt = 0;
  while (true) {
    try {
      // Apply rate limiting throttle if configured
      if (globalRateLimiter) {
        await globalRateLimiter.throttle();
      }

      const response = await fetch(url, options);

      if (response.ok) {
        globalServerErrorText = "";
        return response;
      }

      const isRateLimitOrServerError =
        response.status === 429 || (response.status >= 500 && response.status < 600);

      if (isRateLimitOrServerError && attempt < retries) {
        attempt++;
        let delayMs = baseDelay * Math.pow(2, attempt - 1); // exponential backoff

        if (response.status === 429) {
          const retryAfterHeader = response.headers.get("retry-after");
          let retrySeconds = 10; // Default fallback if no header

          if (retryAfterHeader) {
            const seconds = parseInt(retryAfterHeader, 10);
            if (!isNaN(seconds)) {
              retrySeconds = seconds;
            }
          }

          delayMs = retrySeconds * 1000;

          if (globalRateLimiter) {
            globalRateLimiter.applyRetryAfter(retrySeconds);
          }
        } else {
          // For 5xx server errors
          globalServerErrorText = `[SERVER ERROR] Received ${response.status}. Retrying in ${Math.ceil(delayMs / 1000)}s...`;
        }

        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }

      return response;
    } catch (err: any) {
      if (attempt < retries) {
        attempt++;
        const delayMs = baseDelay * Math.pow(2, attempt - 1);
        globalServerErrorText = `[CONNECTION ERROR] ${err.message || err}. Retrying in ${Math.ceil(delayMs / 1000)}s...`;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      globalServerErrorText = "";
      throw err;
    }
  }
}

export async function fetchCategoryPage(
  apiEndpoint: string,
  categoryTitle: string,
  continueParams: Record<string, string> = {}
): Promise<{
  pages: any[];
  continueParams?: Record<string, string>;
}> {
  const url = new URL(apiEndpoint);
  url.searchParams.set("action", "query");
  url.searchParams.set("generator", "categorymembers");
  url.searchParams.set("gcmtitle", categoryTitle);
  url.searchParams.set("gcmtype", "file|subcat");
  url.searchParams.set("prop", "imageinfo");
  url.searchParams.set("iiprop", "url|size|sha1");
  url.searchParams.set("gcmlimit", "500");
  url.searchParams.set("format", "json");
  url.searchParams.set("origin", "*");

  for (const [key, val] of Object.entries(continueParams)) {
    url.searchParams.set(key, val);
  }

  const response = await fetchWithRetry(url.toString(), {
    headers: {
      "User-Agent": getUserAgent(),
    },
  });

  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`);
  }

  const data = (await response.json()) as any;
  const pages = data.query?.pages ? Object.values(data.query.pages) : [];
  const nextContinue = data.continue;

  return { pages, continueParams: nextContinue };
}

export async function crawl(
  categoryTitle: string,
  currentDepth: number,
  currentRelativePath: string,
  state: CrawlState,
  onUpdate: (catCount: number, fileCount: number) => void
) {
  let normalizedTitle = categoryTitle;
  if (!normalizedTitle.toLowerCase().startsWith("category:")) {
    normalizedTitle = "Category:" + normalizedTitle;
  }

  if (state.visitedCategories.has(normalizedTitle)) {
    return;
  }
  state.visitedCategories.add(normalizedTitle);
  onUpdate(state.visitedCategories.size, state.discoveredFiles.size);

  let continueParams: Record<string, string> | undefined = {};
  const subcategoriesToCrawl: { title: string; relativePath: string }[] = [];

  while (continueParams) {
    try {
      const result = await fetchCategoryPage(state.apiEndpoint, normalizedTitle, continueParams);

      for (const page of result.pages) {
        if (page.ns === 14) {
          const subcatTitle = page.title;
          const subcatFolder = sanitizeName(subcatTitle);
          const subcatRelativePath = state.flat
            ? ""
            : currentRelativePath
            ? join(currentRelativePath, subcatFolder)
            : subcatFolder;

          subcategoriesToCrawl.push({ title: subcatTitle, relativePath: subcatRelativePath });
        } else if (page.ns === 6) {
          const title = page.title;
          const imageinfo = page.imageinfo?.[0];
          if (imageinfo && imageinfo.url) {
            const fileKey = imageinfo.sha1 || imageinfo.url;
            if (!state.discoveredFiles.has(fileKey)) {
              state.discoveredFiles.set(fileKey, {
                pageid: page.pageid,
                title: title,
                url: imageinfo.url,
                size: imageinfo.size || 0,
                sha1: imageinfo.sha1 || "",
                relativePath: currentRelativePath,
              });
              onUpdate(state.visitedCategories.size, state.discoveredFiles.size);
            }
          }
        }
      }

      continueParams = result.continueParams;
    } catch (err: any) {
      process.stdout.write(
        `\n${colors.red}[ERROR] Failed to fetch category members for ${normalizedTitle}: ${err.message}${colors.reset}\n`
      );
      break;
    }
  }

  // Crawl subcategories if we haven't reached the depth limit
  if (currentDepth < state.maxDepth) {
    for (const subcat of subcategoriesToCrawl) {
      await crawl(subcat.title, currentDepth + 1, subcat.relativePath, state, onUpdate);
    }
  }
}

export interface DownloadProgress {
  downloaded: number;
  failed: number;
  total: number;
  active: number;
  bytesDownloaded: number;
  totalBytes: number;
  currentFile: string;
}

export interface FileProgress {
  title: string;
  size: number;
  downloadedBytes: number;
  status: "pending" | "downloading" | "complete" | "failed";
}


function padRight(str: string, length: number): string {
  if (str.length >= length) return str.substring(0, length);
  return str + " ".repeat(length - str.length);
}

function padLeft(str: string, length: number): string {
  if (str.length >= length) return str.substring(0, length);
  return " ".repeat(length - str.length) + str;
}

function renderProgressBar(
  progress: DownloadProgress,
  fileStatuses: FileProgress[],
  startTime: number
) {
  const { downloaded, failed, total, bytesDownloaded, totalBytes } = progress;

  // Clear last render
  if (lastRenderedLinesCount > 0) {
    process.stdout.write(`\x1b[${lastRenderedLinesCount}A\x1b[J`);
  }

  const cols = process.stdout.columns || 80;

  // Col widths: Name (dynamic), Size (12), Status (15), borders/padding (10)
  const nameWidth = Math.max(20, cols - 12 - 15 - 10);
  const lines: string[] = [];

  // Top Border
  lines.push(
    `┌` + `─`.repeat(nameWidth + 2) + `┬` + `─`.repeat(14) + `┬` + `─`.repeat(17) + `┐`
  );

  // Header
  lines.push(
    `│ ` + colors.bold + padRight("File Name", nameWidth) + colors.reset + ` │ ` + colors.bold + padLeft("Size", 12) + colors.reset + ` │ ` + colors.bold + padRight("Status", 15) + colors.reset + ` │`
  );

  // Separator
  lines.push(
    `├` + `─`.repeat(nameWidth + 2) + `┼` + `─`.repeat(14) + `┼` + `─`.repeat(17) + `┤`
  );

  // Center window around the first active/pending index
  let pivot = fileStatuses.findIndex(f => f.status === "downloading" || f.status === "pending");
  if (pivot === -1) {
    pivot = fileStatuses.length - 1;
  }

  const windowSize = 8;
  let start = Math.max(0, pivot - Math.floor(windowSize / 2));
  let end = Math.min(fileStatuses.length, start + windowSize);

  if (end - start < windowSize) {
    start = Math.max(0, end - windowSize);
  }

  if (start > 0) {
    lines.push(
      `│ ` + colors.gray + padRight(`... and ${start} more files above`, nameWidth) + colors.reset + ` │ ` + padLeft("", 12) + ` │ ` + padRight("", 15) + ` │`
    );
  }

  for (let i = start; i < end; i++) {
    const file = fileStatuses[i]!;
    let displayName = file.title.replace(/^File:/i, "");
    if (displayName.length > nameWidth) {
      displayName = displayName.substring(0, nameWidth - 3) + "...";
    }
    const paddedName = padRight(displayName, nameWidth);
    const paddedSize = padLeft(formatBytes(file.size), 12);

    let statusText = "";
    let colorFn = (s: string) => s;

    if (file.status === "complete") {
      statusText = "✔ Complete";
      colorFn = (s) => `${colors.green}${colors.bold}${s}${colors.reset}`;
    } else if (file.status === "failed") {
      statusText = "✘ Failed";
      colorFn = (s) => `${colors.red}${colors.bold}${s}${colors.reset}`;
    } else if (file.status === "downloading") {
      const pct = file.size > 0 ? Math.round((file.downloadedBytes / file.size) * 100) : 0;
      statusText = `⬇ Active (${pct}%)`;
      colorFn = (s) => `${colors.cyan}${colors.bold}${s}${colors.reset}`;
    } else {
      statusText = "○ Pending";
      colorFn = (s) => `${colors.gray}${s}${colors.reset}`;
    }

    const paddedStatus = colorFn(padRight(statusText, 15));
    lines.push(`│ ${paddedName} │ ${paddedSize} │ ${paddedStatus} │`);
  }

  if (end < fileStatuses.length) {
    lines.push(
      `│ ` + colors.gray + padRight(`... and ${fileStatuses.length - end} more files below`, nameWidth) + colors.reset + ` │ ` + padLeft("", 12) + ` │ ` + padRight("", 15) + ` │`
    );
  }

  // Bottom Border
  lines.push(
    `└` + `─`.repeat(nameWidth + 2) + `┴` + `─`.repeat(14) + `┴` + `─`.repeat(17) + `┘`
  );

  // Status line (if rate limited or server error)
  if (globalRateLimiter && globalRateLimiter.isRateLimited) {
    const remainingMs = globalRateLimiter.retryAfterMs();
    const remainingSecs = Math.ceil(remainingMs / 1000);
    lines.push(
      `${colors.yellow}${colors.bold}⚠️  [RATE LIMIT] Server cool-down active. Resuming in ${remainingSecs}s...${colors.reset}`
    );
  } else if (globalServerErrorText) {
    lines.push(
      `${colors.red}${colors.bold}⚠️  ${globalServerErrorText}${colors.reset}`
    );
  }

  // Global Progress Bar
  const percent = total > 0 ? Math.round((downloaded / total) * 100) : 0;
  const barLength = 20;
  const filledLength = Math.round((percent / 100) * barLength);
  const emptyLength = barLength - filledLength;
  const bar = `${colors.green}${"█".repeat(filledLength)}${colors.gray}${"░".repeat(emptyLength)}${colors.reset}`;

  const elapsedSeconds = (Date.now() - startTime) / 1000;
  const speed = bytesDownloaded / (elapsedSeconds || 1);

  const sizeProgress = totalBytes > 0
    ? `${formatBytes(bytesDownloaded)} / ${formatBytes(totalBytes)}`
    : `${formatBytes(bytesDownloaded)}`;

  const speedStr = `${formatBytes(speed)}/s`;

  const globalStatus = `Progress: [${bar}] ${colors.bold}${percent}%${colors.reset} | ${downloaded}/${total} files | Failed: ${colors.red}${failed}${colors.reset} | ${sizeProgress} | Speed: ${colors.cyan}${speedStr}${colors.reset}`;
  lines.push(globalStatus);

  process.stdout.write(lines.join("\n") + "\n");
  lastRenderedLinesCount = lines.length;
}

export async function downloadPool(
  files: CrawledFile[],
  concurrency: number,
  outputDir: string,
  force: boolean,
  onProgress: (progress: DownloadProgress, fileStatuses: FileProgress[]) => void
) {
  let index = 0;
  let downloadedCount = 0;
  let failedCount = 0;
  let activeCount = 0;
  let totalBytesDownloaded = 0;

  const fileStatuses: FileProgress[] = files.map((f) => ({
    title: f.title,
    size: f.size,
    downloadedBytes: 0,
    status: "pending",
  }));

  const totalBytes = files.reduce((acc, f) => acc + f.size, 0);

  const workers = Array.from({ length: Math.min(concurrency, files.length) }).map(async () => {
    while (index < files.length) {
      const fileIndex = index++;
      const file = files[fileIndex];
      if (!file) break;

      const sanitizedFilename = sanitizeName(file.title);
      const destinationDir = join(outputDir, file.relativePath);
      const destinationPath = join(destinationDir, sanitizedFilename);

      // Skip checking if file exists and matches size (unless --force is specified)
      let fileExists = false;
      if (!force) {
        try {
          const fileStat = await stat(destinationPath);
          if (file.size > 0) {
            fileExists = fileStat.size === file.size;
          } else {
            fileExists = true; // file exists, size metadata is missing or 0
          }
        } catch {}
      }

      if (fileExists) {
        fileStatuses[fileIndex]!.status = "complete";
        fileStatuses[fileIndex]!.downloadedBytes = file.size;
        totalBytesDownloaded += file.size;
        downloadedCount++;
        onProgress(
          {
            downloaded: downloadedCount,
            failed: failedCount,
            total: files.length,
            active: activeCount,
            bytesDownloaded: totalBytesDownloaded,
            totalBytes,
            currentFile: file.title,
          },
          fileStatuses
        );
        continue;
      }

      activeCount++;
      fileStatuses[fileIndex]!.status = "downloading";

      onProgress(
        {
          downloaded: downloadedCount,
          failed: failedCount,
          total: files.length,
          active: activeCount,
          bytesDownloaded: totalBytesDownloaded,
          totalBytes,
          currentFile: file.title,
        },
        fileStatuses
      );

      let writer;
      let downloadedBytesForFile = 0;
      try {
        await mkdir(destinationDir, { recursive: true });

        const response = await fetchWithRetry(file.url, {
          headers: {
            "User-Agent": getUserAgent(),
          },
        });

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }

        writer = Bun.file(destinationPath).writer();
        if (response.body) {
          const reader = response.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              writer.write(value);
              downloadedBytesForFile += value.length;
              totalBytesDownloaded += value.length;
              fileStatuses[fileIndex]!.downloadedBytes += value.length;

              onProgress(
                {
                  downloaded: downloadedCount,
                  failed: failedCount,
                  total: files.length,
                  active: activeCount,
                  bytesDownloaded: totalBytesDownloaded,
                  totalBytes,
                  currentFile: file.title,
                },
                fileStatuses
              );
            }
          }
        }
        await writer.end();
        writer = null;
        fileStatuses[fileIndex]!.status = "complete";
      } catch (err) {
        failedCount++;
        fileStatuses[fileIndex]!.status = "failed";
        if (writer) {
          try {
            await writer.end();
          } catch {}
        }
        totalBytesDownloaded -= downloadedBytesForFile;
        fileStatuses[fileIndex]!.downloadedBytes = 0;
        try {
          await unlink(destinationPath);
        } catch {}
      } finally {
        activeCount--;
        downloadedCount++;
        onProgress(
          {
            downloaded: downloadedCount,
            failed: failedCount,
            total: files.length,
            active: activeCount,
            bytesDownloaded: totalBytesDownloaded,
            totalBytes,
            currentFile: file ? file.title : "",
          },
          fileStatuses
        );
      }
    }
  });

  await Promise.all(workers);
}

function printHelp() {
  console.log(`
${colors.bold}${colors.green}wmdl - Wikimedia Category Media Downloader${colors.reset}

${colors.bold}Usage:${colors.reset}
  bun run index.ts <category-name> [options]

${colors.bold}Arguments:${colors.reset}
  <category-name>             The Wikimedia category to download (e.g. "Waterfalls" or "Category:Waterfalls")

${colors.bold}Options:${colors.reset}
  -o, --output <dir>          Output directory (default: ./downloads/<category-name>)
  -d, --depth <num>           Maximum subcategory recursion depth (default: 5)
  -c, --concurrency <num>     Number of concurrent downloads (default: 2)
  -a, --api <url>             MediaWiki API URL (default: https://commons.wikimedia.org/w/api.php)
  --rate-limit <num>          Max requests per minute across crawl and download (default: 60)
  -m, --contact <email>       Your contact email (recommended by Wikimedia to prevent CDN blocks)
  -f, --force                 Force redownloading and overwrite existing files
  --flat                      Download all files into a single folder (no subdirectories for subcategories)
  --dry-run                   Print categories and files to be downloaded without downloading
  -h, --help                  Show this help message
`);
}

async function main() {
  const options = {
    output: {
      type: "string",
      short: "o",
    },
    depth: {
      type: "string",
      short: "d",
      default: "5",
    },
    concurrency: {
      type: "string",
      short: "c",
      default: "2",
    },
    api: {
      type: "string",
      short: "a",
      default: "https://commons.wikimedia.org/w/api.php",
    },
    "rate-limit": {
      type: "string",
      default: "60",
    },
    contact: {
      type: "string",
      short: "m",
    },
    "dry-run": {
      type: "boolean",
    },
    flat: {
      type: "boolean",
    },
    force: {
      type: "boolean",
      short: "f",
    },
    help: {
      type: "boolean",
      short: "h",
    },
  } as const;

  let parsed;
  try {
    parsed = parseArgs({
      args: Bun.argv.slice(2),
      options,
      strict: true,
      allowPositionals: true,
    });
  } catch (err: any) {
    console.error(`${colors.red}Error parsing arguments: ${err.message}${colors.reset}`);
    printHelp();
    process.exit(1);
  }

  const { values, positionals } = parsed;

  if (values.help) {
    printHelp();
    process.exit(0);
  }

  const categoryName = positionals[0];
  if (!categoryName) {
    console.error(`${colors.red}Error: Category name is required.${colors.reset}`);
    printHelp();
    process.exit(1);
  }

  const apiEndpoint = values.api || "https://commons.wikimedia.org/w/api.php";
  const maxDepth = parseInt(values.depth || "5", 10);
  const concurrency = parseInt(values.concurrency || "2", 10);
  const rateLimitVal = parseInt(values["rate-limit"] || "60", 10);
  const dryRun = !!values["dry-run"];
  const flat = !!values.flat;
  const force = !!values.force;
  globalContactEmail = values.contact || "";

  if (isNaN(maxDepth) || maxDepth < 0) {
    console.error(`${colors.red}Error: Depth must be a non-negative number.${colors.reset}`);
    process.exit(1);
  }

  if (isNaN(concurrency) || concurrency <= 0) {
    console.error(`${colors.red}Error: Concurrency must be a positive number.${colors.reset}`);
    process.exit(1);
  }

  if (isNaN(rateLimitVal) || rateLimitVal <= 0) {
    console.error(`${colors.red}Error: Rate limit must be a positive number.${colors.reset}`);
    process.exit(1);
  }

  globalRateLimiter = new RateLimiter(rateLimitVal);

  const outputDir = values.output || join(process.cwd(), "downloads", sanitizeName(categoryName));

  if (!globalContactEmail && !dryRun) {
    console.log(
      `${colors.yellow}Warning: No contact email provided via --contact / -m. Wikimedia may aggressively rate-limit or block anonymous/generic clients.${colors.reset}\n`
    );
  }

  console.log(`${colors.cyan}--- Configuration ---${colors.reset}`);
  console.log(`Category:    ${colors.bold}${categoryName}${colors.reset}`);
  console.log(`API Endpoint: ${apiEndpoint}`);
  console.log(`Max Depth:    ${maxDepth}`);
  console.log(`Concurrency:  ${concurrency}`);
  console.log(`Rate Limit:   ${rateLimitVal} req/min`);
  if (globalContactEmail) console.log(`Contact:     ${globalContactEmail}`);
  console.log(`Output Dir:   ${outputDir}`);
  console.log(`Structure:    ${flat ? "Flat" : "Nested (by subcategory)"}`);
  console.log(`Force Override: ${force ? "Yes" : "No"}`);
  if (dryRun) console.log(`${colors.yellow}Mode:         Dry Run (No files will be written)${colors.reset}`);
  console.log(`---------------------\n`);

  const crawlState: CrawlState = {
    visitedCategories: new Set(),
    discoveredFiles: new Map(),
    apiEndpoint,
    maxDepth,
    flat,
  };

  process.stdout.write(`Discovering categories and files...`);

  await crawl(categoryName, 0, "", crawlState, (catCount, fileCount) => {
    process.stdout.write(
      `\rDiscovering: ${colors.bold}${catCount}${colors.reset} categories, ${colors.bold}${fileCount}${colors.reset} unique files...`
    );
  });

  const totalFiles = crawlState.discoveredFiles.size;
  const filesList = Array.from(crawlState.discoveredFiles.values());
  const totalBytes = filesList.reduce((acc, f) => acc + f.size, 0);

  process.stdout.write(`\n\n${colors.green}Discovery complete!${colors.reset}\n`);
  console.log(
    `Found ${colors.bold}${crawlState.visitedCategories.size}${colors.reset} categories and ${colors.bold}${totalFiles}${colors.reset} unique files (Total size: ${colors.bold}${formatBytes(totalBytes)}${colors.reset}).`
  );

  if (dryRun) {
    console.log(`\n${colors.yellow}--- Dry Run Details ---${colors.reset}`);
    console.log(`${colors.bold}Subcategories scanned (${crawlState.visitedCategories.size}):${colors.reset}`);
    for (const cat of crawlState.visitedCategories) {
      console.log(`  - ${colors.gray}${cat}${colors.reset}`);
    }
    console.log(`\n${colors.bold}Files list (${totalFiles}):${colors.reset}`);
    for (const file of filesList) {
      const dest = flat ? sanitizeName(file.title) : join(file.relativePath, sanitizeName(file.title));
      console.log(
        `  - ${colors.green}${dest}${colors.reset} (${formatBytes(file.size)}) -> ${colors.gray}${file.url}${colors.reset}`
      );
    }
    console.log(`------------------------`);
    process.exit(0);
  }

  if (totalFiles === 0) {
    console.log(`No files found to download.`);
    process.exit(0);
  }

  console.log(`\nStarting download...`);
  const downloadStartTime = Date.now();

  let lastProgress: DownloadProgress | null = null;
  let lastStatuses: FileProgress[] = [];

  const uiTimer = setInterval(() => {
    if (lastProgress) {
      renderProgressBar(lastProgress, lastStatuses, downloadStartTime);
    }
  }, 200);

  try {
    await downloadPool(filesList, concurrency, outputDir, force, (progress, statuses) => {
      lastProgress = progress;
      lastStatuses = statuses;
      renderProgressBar(progress, statuses, downloadStartTime);
    });
  } finally {
    clearInterval(uiTimer);
  }

  const totalTime = ((Date.now() - downloadStartTime) / 1000).toFixed(1);
  console.log(`\n\n${colors.bold}${colors.green}Success!${colors.reset} Downloaded files to: ${outputDir}`);
  console.log(`Finished in ${totalTime}s.`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`\n${colors.red}Fatal Error: ${err.message}${colors.reset}`);
    process.exit(1);
  });
}