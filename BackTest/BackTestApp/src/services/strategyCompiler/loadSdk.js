import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sdkDir } from './sdkLocation.js';

/** Read the SDK's types, version and template from wherever it is installed. */
export async function loadSdk(dir = sdkDir()) {
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const sdkDts = readFileSync(path.join(dir, 'index.d.ts'), 'utf8');
  const template = await import(pathToFileURL(path.join(dir, 'template.js')).href);
  return { dir, sdkVersion: pkg.version, sdkDts, template };
}
