# wmdl - Wikimedia Category Media Downloader CLI

`wmdl` is a fast, robust, and polite command-line tool built with [Bun](https://bun.sh) to recursively crawl and download all media files from a Wikimedia Commons category, including all its subcategories.

It is designed to be highly respectful of Wikimedia's APIs, featuring a stateless rate limiter, exponential backoff, and compliant headers, wrapped in a premium, real-time Terminal User Interface (TUI).

---

## Features

- 🌀 **Recursive Crawler**: Traverses subcategory trees up to a configurable depth limit.
- 🔁 **Circular Loop Safety**: Automatically detects and prevents circular category loops.
- 🚀 **Concurrent Downloader**: Downloads multiple files in parallel using Bun's native optimized `FileSink` streaming.
- ⏯️ **Resume Support**: Checks existing files and skips them if the file size on disk matches the metadata size.
- 🛑 **Polite Rate Limiting**: Enforces a default `60 req/min` global speed limit, adds randomized delay jitter, parses HTTP `429 Retry-After` response headers, and implements compliant `User-Agent` contact headers.
- 📊 **Premium TUI**: Displays a dynamically resizing sliding window table of download statuses, live download speeds, network warning/rate-limit cooldown countdowns, and a global progress bar.

---

## Installation

Ensure you have [Bun](https://bun.sh) installed. Then, clone the repository and install dependencies (if any):

```bash
bun install
```

---

## Usage

Run the downloader by specifying a category name:

```bash
bun run index.ts "Category:Seattle in the 1890s" [options]
```

### Options

| Option | Short | Default | Description |
| :--- | :--- | :--- | :--- |
| `--output <dir>` | `-o` | `./downloads/<category>` | Output directory to save the files. |
| `--depth <num>` | `-d` | `5` | Maximum subcategory recursion depth. |
| `--concurrency <num>` | `-c` | `2` | Number of concurrent downloads. |
| `--rate-limit <num>` | | `60` | Max requests per minute across crawler & downloader. |
| `--contact <email>` | `-m` | | Your contact email (recommended by Wikimedia to avoid CDN blocks). |
| `--force` | `-f` | | Force redownload and overwrite existing completed files. |
| `--flat` | | | Download all files into a single folder (disables subcategory folders). |
| `--dry-run` | | | Discover files and scan categories without downloading them. |
| `--api <url>` | `-a` | Wikimedia Commons | Alternative MediaWiki API endpoint URL. |
| `--help` | `-h` | | Show help menu. |

---

## Examples

### 1. Perform a Dry Run (Scan Only)
Check how many categories and unique files exist before downloading:
```bash
bun run index.ts "Seattle in the 1890s" --dry-run
```

### 2. Standard Nested Download with Contact Email
Download recursively (creating directories matching subcategories) with a compliant contact User-Agent header:
```bash
bun run index.ts "Waterfalls in Washington (state)" -m user@example.com
```

### 3. Flat Download with Custom Concurrency & Rate Limit
Download all files directly into one folder, downloading 3 files at a time with a rate limit of 90 requests/minute:
```bash
bun run index.ts "Glaciers of Alaska" --flat -c 3 --rate-limit 90 -m user@example.com
```

### 4. Resuming an Interrupted Download
If your download gets interrupted, simply re-run the same command. `wmdl` will read your files on disk, match their sizes, and instantly skip the completed ones:
```bash
bun run index.ts "Seattle in the 1890s" -m user@example.com
```
*To override resumption and redownload everything, pass `-f` or `--force`.*

---

## Running Tests

`wmdl` comes with an automated unit-test suite covering rate limiter delays, loop prevention, filename sanitization, and downloader worker behaviors:

```bash
bun test
```
