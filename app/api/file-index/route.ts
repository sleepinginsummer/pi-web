import { NextRequest, NextResponse } from "next/server";
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs";
import path from "path";
import {
  getAllowedFileRoots,
  isExistingFilePathAllowed,
  isFilePathAllowed,
  isWindowsAbsolutePath,
} from "@/lib/file-access";
import { readOnlyGitEnvironment } from "@/lib/git-environment";
import { buildEntriesFromFiles, filterFileEntries, type FileIndexEntry } from "@/lib/file-fuzzy";
import { isHiddenOutsideGit } from "@/lib/file-tree-visibility";

const execFileAsync = promisify(execFile);

/** Cap on the plain (no-query) response used as the client-side index */
const MAX_FILES = 5000;
/** Hard caps on the full in-memory listing that ?q= searches against */
const GIT_HARD_CAP = 200_000;
const WALK_HARD_CAP = 50_000;
const MAX_WALK_DEPTH = 8;
const MAX_QUERY_LENGTH = 500;
const CACHE_TTL_MS = 10_000;
const CACHE_MAX_ENTRIES = 20;
/** Directories read in parallel by the non-git fallback. */
const WALK_CONCURRENCY = 4;

interface FileListing {
  /** Full listing up to the hard cap (not the client cap) */
  files: string[];
  /** True when even the hard cap was exceeded */
  hardTruncated: boolean;
}

interface WalkEntry {
  abs: string;
  rel: string;
  depth: number;
}

interface CacheEntry {
  listing: FileListing;
  /** Derived lazily on the first ?q= search against this listing */
  entries?: FileIndexEntry[];
  expiresAt: number;
}

// Per-cwd cache on globalThis so it survives Next.js hot-reload; the @ menu
// re-requests on every open and searches on every keystroke, so listings must
// not be recomputed within a short window.
declare global {
  var __piFileIndexCache: Map<string, CacheEntry> | undefined;
  var __piFileIndexInFlight: Map<string, Promise<FileListing>> | undefined;
}

function getIndexCache(): Map<string, CacheEntry> {
  if (!globalThis.__piFileIndexCache) globalThis.__piFileIndexCache = new Map();
  return globalThis.__piFileIndexCache;
}

function getInFlightLoads(): Map<string, Promise<FileListing>> {
  if (!globalThis.__piFileIndexInFlight) globalThis.__piFileIndexInFlight = new Map();
  return globalThis.__piFileIndexInFlight;
}

/**
 * 真正的 LRU：命中或写入都把它移到末尾，超限只淘汰最久未用的那几条。
 * 以前的 `cache.clear()` 会在第 21 个目录上把全部缓存一起丢掉。
 */
function storeCacheEntry(cache: Map<string, CacheEntry>, cwd: string, entry: CacheEntry): void {
  cache.delete(cwd);
  cache.set(cwd, entry);
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

async function listWithGit(cwd: string): Promise<FileListing | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", cwd, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { timeout: 10_000, maxBuffer: 64 * 1024 * 1024, env: readOnlyGitEnvironment() },
    );
    // --cached lists a path once per index stage, so a file in a merge conflict
    // would show two or three times.
    const all = [...new Set(stdout.split("\0").filter(Boolean))];
    if (all.length > GIT_HARD_CAP) {
      return { files: all.slice(0, GIT_HARD_CAP), hardTruncated: true };
    }
    return { files: all, hardTruncated: false };
  } catch {
    // Not a git repo (or git unavailable) — caller falls back to readdir walk.
    return null;
  }
}

async function listWithWalk(cwd: string): Promise<FileListing> {
  const files: string[] = [];
  // BFS so shallow files win when the cap truncates the listing. One level at a
  // time keeps that order deterministic while the reads run asynchronously: a
  // synchronous readdir walk of a 50,000-file directory froze the event loop
  // (and every SSE stream with it) for the whole traversal.
  let level: WalkEntry[] = [{ abs: cwd, rel: "", depth: 0 }];
  while (level.length > 0) {
    const nextLevel: WalkEntry[] = [];
    for (let start = 0; start < level.length; start += WALK_CONCURRENCY) {
      const batch = level.slice(start, start + WALK_CONCURRENCY);
      const listings = await Promise.all(batch.map(async (entry) => {
        try {
          return await fs.promises.readdir(entry.abs, { withFileTypes: true });
        } catch {
          return [];
        }
      }));
      for (const [batchIndex, dirents] of listings.entries()) {
        const entry = batch[batchIndex];
        for (const d of dirents) {
          // The file tree's name list, only for this non-git fallback. Git repos
          // rely on .gitignore instead (matches the TUI's fd behavior).
          if (isHiddenOutsideGit(d.name)) continue;
          const childRel = entry.rel ? `${entry.rel}/${d.name}` : d.name;
          if (d.isDirectory()) {
            if (entry.depth + 1 <= MAX_WALK_DEPTH) {
              nextLevel.push({ abs: path.join(entry.abs, d.name), rel: childRel, depth: entry.depth + 1 });
            }
          } else if (d.isFile()) {
            if (files.length >= WALK_HARD_CAP) {
              return { files, hardTruncated: true };
            }
            files.push(childRel);
          }
        }
      }
    }
    level = nextLevel;
  }
  return { files, hardTruncated: false };
}

async function listFiles(cwd: string): Promise<FileListing> {
  const inFlight = getInFlightLoads();
  const pending = inFlight.get(cwd);
  // 缓存刚过期时前端连击会同时触发多次 git ls-files / 目录遍历：并发的同一 cwd 共享一次。
  if (pending) return pending;
  const task = (async () => (await listWithGit(cwd)) ?? listWithWalk(cwd))();
  inFlight.set(cwd, task);
  try {
    return await task;
  } finally {
    inFlight.delete(cwd);
  }
}

// GET /api/file-index?cwd=/abs/path[&q=query]
// Without q: { files: string[] (relative to cwd, capped at MAX_FILES),
// truncated: boolean } — the client-side index for local filtering.
// With q: { matches: { path, isDir }[] } — ranked against the FULL listing so
// repos larger than MAX_FILES still find deep files (cap applied after
// matching, like the TUI passing the query to fd).
// Guarded by the same allow-list as /api/files.
export async function GET(req: NextRequest) {
  try {
    const cwd = req.nextUrl.searchParams.get("cwd") ?? "";
    if (!cwd || (!cwd.startsWith("/") && !isWindowsAbsolutePath(cwd))) {
      return NextResponse.json({ error: "cwd must be an absolute path" }, { status: 400 });
    }
    const query = req.nextUrl.searchParams.get("q")?.slice(0, MAX_QUERY_LENGTH) ?? "";

    const allowedRoots = await getAllowedFileRoots();
    if (!isFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(cwd);
    } catch {
      return NextResponse.json({ error: "Directory not found" }, { status: 404 });
    }
    if (!stat.isDirectory()) {
      return NextResponse.json({ error: "Not a directory" }, { status: 400 });
    }
    if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const cache = getIndexCache();
    const now = Date.now();
    let cached = cache.get(cwd);
    if (cached && cached.expiresAt > now) {
      storeCacheEntry(cache, cwd, cached);
    } else {
      const listing = await listFiles(cwd);
      // A cold walk can outlast the TTL. Concurrent readers share the derived index too.
      const completedAt = Date.now();
      for (const [key, entry] of cache) {
        if (entry.expiresAt <= completedAt) cache.delete(key);
      }
      const shared = cache.get(cwd);
      cached = shared?.listing === listing ? shared : { listing, expiresAt: completedAt + CACHE_TTL_MS };
      storeCacheEntry(cache, cwd, cached);
    }

    if (query) {
      cached.entries ??= buildEntriesFromFiles(cached.listing.files);
      return NextResponse.json({ matches: filterFileEntries(cached.entries, query) });
    }

    const { files, hardTruncated } = cached.listing;
    return NextResponse.json({
      files: files.slice(0, MAX_FILES),
      truncated: hardTruncated || files.length > MAX_FILES,
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
