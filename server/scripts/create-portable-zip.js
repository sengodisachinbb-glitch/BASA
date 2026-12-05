import fs from 'node:fs';
import path from 'node:path';
import { zipSync } from 'fflate';
import { PROJECT_ROOT } from '../config.js';

const EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  '.gradle',
  '.kotlin',
  '.idea',
  '.cxx',
  '.wxt',
  '.output',
  'dist',
  'dist-zip',
  'build',
  'server/data',
  'server/uploads',
  'web/app/public/downloads',
  '_basa_custom_assets',
]);

const EXCLUDED_FILES = new Set(['.env', '.env.local', 'local.properties', 'keystore.properties']);
const EXCLUDED_EXTS = new Set(['.apk', '.aab', '.db', '.db-tmp', '.jks', '.keystore', '.log', '.tsbuildinfo']);

function shouldExclude(relPath, isDir) {
  const norm = relPath.replace(/\\/g, '/');
  if (!norm) return false;
  if (EXCLUDED_DIRS.has(norm)) return true;
  const base = path.basename(norm);
  if (isDir && EXCLUDED_DIRS.has(base)) return true;
  if (!isDir && (EXCLUDED_FILES.has(base) || EXCLUDED_EXTS.has(path.extname(base).toLowerCase()))) return true;
  return false;
}

function collectFiles(dir, prefix = 'BASA2.0-web', out = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = path.relative(PROJECT_ROOT, abs);
    if (shouldExclude(rel, entry.isDirectory())) continue;
    if (entry.isDirectory()) {
      collectFiles(abs, prefix, out);
    } else if (entry.isFile()) {
      const zipPath = `${prefix}/${rel.replace(/\\/g, '/')}`;
      out[zipPath] = new Uint8Array(fs.readFileSync(abs));
    }
  }
  return out;
}

function main() {
  const outDir = path.join(PROJECT_ROOT, 'dist-zip');
  fs.mkdirSync(outDir, { recursive: true });
  const zipPath = path.join(outDir, 'BASA-2.0-Web-Portable.zip');
  const files = collectFiles(PROJECT_ROOT);
  const compressed = zipSync(files, { level: 6 });
  fs.writeFileSync(zipPath, Buffer.from(compressed));
  console.log(`[zip] Created portable archive: ${zipPath} (${(compressed.length / (1024 * 1024)).toFixed(2)} MB, ${Object.keys(files).length} files)`);
}

main();
