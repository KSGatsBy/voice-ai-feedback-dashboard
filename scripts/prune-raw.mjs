import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { readJSON } from '../lib/data.mjs';

const root = process.cwd();
const referenced = new Set();

async function collectRefsFromFile(filePath) {
  const data = await readJSON(filePath, null).catch(() => null);
  if (!data) return;
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node.evidence_ref === 'string' && node.evidence_ref.startsWith('data/')) {
      referenced.add(path.normalize(node.evidence_ref));
    }
    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') visit(val);
    }
  };
  visit(data);
}

async function scanJsonRefs(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full);
    if (rel === path.join('data', 'raw') || rel === path.join('data', 'test', 'data', 'raw')) continue;
    if (entry.isDirectory()) await scanJsonRefs(full);
    else if (entry.isFile() && entry.name.endsWith('.json')) await collectRefsFromFile(full);
  }
}

await collectRefsFromFile(path.join(root, 'comments.json'));
await scanJsonRefs(path.join(root, 'data'));

let removedFiles = 0;
let keptFiles = 0;

async function pruneRawDir(rawRoot) {
  const runs = await readdir(rawRoot, { withFileTypes: true }).catch(() => []);
  for (const runEntry of runs) {
    const runPath = path.join(rawRoot, runEntry.name);
    if (!runEntry.isDirectory()) continue;
    const files = await readdir(runPath, { withFileTypes: true }).catch(() => []);
    let remainingInRun = 0;
    for (const f of files) {
      const fullPath = path.join(runPath, f.name);
      const relPath = path.normalize(path.relative(root, fullPath));
      if (referenced.has(relPath)) {
        keptFiles++;
        remainingInRun++;
      } else {
        await rm(fullPath, { force: true });
        removedFiles++;
      }
    }
    if (remainingInRun === 0) {
      await rm(runPath, { recursive: true, force: true });
    }
  }
}

await pruneRawDir(path.join(root, 'data/raw'));
await pruneRawDir(path.join(root, 'data/test/data/raw'));

console.log(`Pruned ${removedFiles} unreferenced raw evidence files; retained ${keptFiles} referenced evidence files.`);
