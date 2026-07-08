import { test, expect, mock, describe, beforeEach, afterEach } from "bun:test";
import { sanitizeName, formatBytes, RateLimiter, crawl, downloadPool } from "./index";
import { join } from "node:path";
import { rm, mkdir } from "node:fs/promises";

describe("wmdl unit tests", () => {
  // Test sanitization
  test("sanitizeName sanitizes category and file names", () => {
    expect(sanitizeName("Category:Waterfalls")).toBe("Waterfalls");
    expect(sanitizeName("File:Example Image.jpg")).toBe("Example Image.jpg");
    expect(sanitizeName("Category:A/B\\C:D*E?F\"G<H>I|J")).toBe("A_B_C_D_E_F_G_H_I_J");
  });

  // Test byte formatting
  test("formatBytes formats numbers correctly", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(1048576)).toBe("1 MB");
    expect(formatBytes(1572864, 1)).toBe("1.5 MB");
  });

  // Test RateLimiter
  test("RateLimiter limits request rates", async () => {
    // 600 req/min = 1 req every 100ms
    const limiter = new RateLimiter(600);
    const startTime = Date.now();

    await limiter.throttle(); // Should resolve instantly
    await limiter.throttle(); // Should wait ~100ms
    await limiter.throttle(); // Should wait ~100ms

    const duration = Date.now() - startTime;
    expect(duration).toBeGreaterThanOrEqual(180); // allowing a small margin of error (e.g. 180ms)
  });

  // Test Category crawling including circular dependencies
  test("crawl handles subcategories and prevents circular loops", async () => {
    const originalFetch = global.fetch;

    // Mock Wikimedia query API responses
    global.fetch = (async (url: string | Request | URL) => {
      const urlObj = new URL(url);
      const gcmtitle = urlObj.searchParams.get("gcmtitle");

      if (gcmtitle === "Category:Root") {
        return Promise.resolve(new Response(JSON.stringify({
          query: {
            pages: {
              "1": { pageid: 1, ns: 14, title: "Category:Sub1" },
              "2": { pageid: 2, ns: 6, title: "File:RootFile.jpg", imageinfo: [{ url: "https://example.com/root.jpg", size: 100, sha1: "rootsha" }] }
            }
          }
        })));
      }

      if (gcmtitle === "Category:Sub1") {
        return Promise.resolve(new Response(JSON.stringify({
          query: {
            pages: {
              "3": { pageid: 3, ns: 14, title: "Category:Root" }, // Circular loop back to Root
              "4": { pageid: 4, ns: 6, title: "File:Sub1File.png", imageinfo: [{ url: "https://example.com/sub1.png", size: 200, sha1: "sub1sha" }] }
            }
          }
        })));
      }

      return Promise.resolve(new Response(JSON.stringify({ query: { pages: {} } })));
    }) as any;

    const state = {
      visitedCategories: new Set<string>(),
      discoveredFiles: new Map(),
      apiEndpoint: "https://commons.wikimedia.org/w/api.php",
      maxDepth: 5,
      flat: false
    };

    let updates = 0;
    await crawl("Category:Root", 0, "", state, () => {
      updates++;
    });

    // Circular dependency should terminate and visit only the 2 categories
    expect(state.visitedCategories.size).toBe(2);
    expect(state.visitedCategories.has("Category:Root")).toBe(true);
    expect(state.visitedCategories.has("Category:Sub1")).toBe(true);

    // Discovered files should be exactly 2
    expect(state.discoveredFiles.size).toBe(2);
    expect(state.discoveredFiles.has("rootsha")).toBe(true);
    expect(state.discoveredFiles.has("sub1sha")).toBe(true);

    const rootFile = state.discoveredFiles.get("rootsha");
    expect(rootFile.title).toBe("File:RootFile.jpg");
    expect(rootFile.relativePath).toBe("");

    const sub1File = state.discoveredFiles.get("sub1sha");
    expect(sub1File.title).toBe("File:Sub1File.png");
    expect(sub1File.relativePath).toBe("Sub1"); // subcategory name stripped of Category: and sanitized

    global.fetch = originalFetch;
  });

  // Test Concurrency Download Pool
  test("downloadPool downloads files concurrently and updates progress", async () => {
    const originalFetch = global.fetch;

    // Mock fetch to simulate downloading file chunks
    global.fetch = (async () => {
      return Promise.resolve(new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.close();
          }
        })
      ));
    }) as any;

    const files = [
      { pageid: 1, title: "File:Image1.jpg", url: "https://example.com/1.jpg", size: 3, sha1: "sha1", relativePath: "" },
      { pageid: 2, title: "File:Image2.jpg", url: "https://example.com/2.jpg", size: 3, sha1: "sha2", relativePath: "Sub" }
    ];

    const progressLogs: any[] = [];
    const testOutputDir = "./test_run_downloads";

    await downloadPool(files, 2, testOutputDir, false, (progress) => {
      progressLogs.push({ ...progress });
    });

    // Check that we got progress updates
    expect(progressLogs.length).toBeGreaterThan(0);
    const lastProgress = progressLogs[progressLogs.length - 1];
    expect(lastProgress.downloaded).toBe(2);
    expect(lastProgress.failed).toBe(0);

    // Cleanup files
    try {
      await rm(testOutputDir, { recursive: true, force: true });
    } catch {}

    global.fetch = originalFetch;
  });

  // Test downloadPool resume skip behaviour
  test("downloadPool skips already downloaded files when force is false", async () => {
    const originalFetch = global.fetch;

    let fetchCount = 0;
    global.fetch = mock((url) => {
      fetchCount++;
      return Promise.resolve(new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.close();
          }
        })
      ));
    }) as any;

    const files = [
      { pageid: 1, title: "File:Exists.jpg", url: "https://example.com/exists.jpg", size: 3, sha1: "exists-sha", relativePath: "" },
      { pageid: 2, title: "File:DownloadMe.jpg", url: "https://example.com/download.jpg", size: 3, sha1: "download-sha", relativePath: "" }
    ];

    const testOutputDir = "./test_resume_downloads";
    
    // Create the first file manually with size 3
    await mkdir(testOutputDir, { recursive: true });
    await Bun.write(join(testOutputDir, "Exists.jpg"), new Uint8Array([9, 9, 9]));

    const progressLogs: any[] = [];
    await downloadPool(files, 1, testOutputDir, false, (progress) => {
      progressLogs.push({ ...progress });
    });

    // Check that we got progress updates
    expect(progressLogs.length).toBeGreaterThan(0);
    const lastProgress = progressLogs[progressLogs.length - 1];
    expect(lastProgress.downloaded).toBe(2);
    expect(lastProgress.failed).toBe(0);

    // Verify only 1 fetch was made (for the second file)
    expect(fetchCount).toBe(1);

    // Cleanup files
    try {
      await rm(testOutputDir, { recursive: true, force: true });
    } catch {}

    global.fetch = originalFetch;
  });
});
