import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const DOMAIN_DIR = resolve(process.cwd(), 'src/domain');

function listTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      results.push(...listTsFiles(fullPath));
    } else if (entry.endsWith('.ts')) {
      results.push(fullPath);
    }
  }
  return results;
}

function extractImportSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const staticImportRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynamicImportRe = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  const requireRe = /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

  for (const regex of [staticImportRe, dynamicImportRe, requireRe]) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(source)) !== null) {
      if (match[1]) {
        specifiers.push(match[1]);
      }
    }
  }
  return specifiers;
}

describe('Zero-I/O boundary in src/domain/', () => {
  it('8. asserts src/domain/ imports only node:crypto and internal ./ domain modules', () => {
    const domainFiles = listTsFiles(DOMAIN_DIR);
    expect(domainFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];

    for (const filePath of domainFiles) {
      const content = readFileSync(filePath, 'utf8');
      const specifiers = extractImportSpecifiers(content);

      for (const spec of specifiers) {
        const isAllowed = spec === 'node:crypto' || spec.startsWith('./');
        if (!isAllowed) {
          violations.push(`${filePath}: disallowed import '${spec}'`);
        }
      }

      // Also guard against non-deterministic wall-clock / RNG / env access inside domain.
      if (/\bDate\.now\s*\(/.test(content)) {
        violations.push(`${filePath}: disallowed Date.now() call`);
      }
      if (/\bMath\.random\s*\(/.test(content)) {
        violations.push(`${filePath}: disallowed Math.random() call`);
      }
      if (/\bprocess\.env\b/.test(content)) {
        violations.push(`${filePath}: disallowed process.env access`);
      }
    }

    expect(violations).toEqual([]);
  });
});
