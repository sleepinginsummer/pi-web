import { readdir, readFile, writeFile, rename } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";

const compress = promisify(brotliCompress);

/** 构建时预压缩，运行时只传文件，避免每个静态请求都消耗压缩 CPU。 */
export async function precompressStaticFiles(packageRoot) {
  const staticRoot = join(packageRoot, ".next", "static");
  const sources = [];
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && /\.(?:js|css)$/.test(entry.name)) sources.push(path);
    }
  }
  await walk(staticRoot);
  sources.sort();
  const files = [];
  let originalBytes = 0;
  let compressedBytes = 0;
  let cursor = 0;
  async function worker() {
    for (;;) {
      const path = sources[cursor++];
      if (!path) return;
      const original = await readFile(path);
      if (original.length < 1024) continue;
      const compressed = await compress(original, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
      if (compressed.length >= original.length) continue;
      await writeFile(`${path}.br`, compressed);
      files.push(`/_next/static/${relative(staticRoot, path).split(sep).join("/")}`);
      originalBytes += original.length;
      compressedBytes += compressed.length;
    }
  }
  // 两个 worker 限制构建时压缩缓冲与 CPU 峰值。
  await Promise.all([worker(), worker()]);
  files.sort();
  const manifestPath = join(packageRoot, ".next", "brotli-manifest.json");
  const stagingPath = `${manifestPath}.${process.pid}.tmp`;
  await writeFile(stagingPath, JSON.stringify({ format: 1, files }));
  await rename(stagingPath, manifestPath);
  return { assets: files.length, originalBytes, compressedBytes };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  // 单独编译 HTTP 传输器，发布包的 Node 入口不依赖 TypeScript 或运行时转译器。
  const ts = await import("typescript");
  const source = await readFile(join(root, "lib", "static-brotli.ts"), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  await writeFile(join(root, ".next", "static-brotli.cjs"), compiled.outputText);
  console.log("[pi-web] Brotli 静态资源", await precompressStaticFiles(root));
}
