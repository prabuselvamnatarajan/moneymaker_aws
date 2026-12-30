import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CANDIDATES = [
  process.env.STRATEGY_SDK_DIR,
  path.resolve(here, '../strategy-sdk'),
  path.resolve(here, '../../../shared/strategy-sdk'),
].filter(Boolean);

/** The SDK runtime source that is loaded into every isolate. */
export function sdkRuntimeSource() {
  const dir = CANDIDATES.find((d) => existsSync(path.join(d, 'index.js')));
  if (!dir) throw new Error(`strategy SDK not found; looked in ${CANDIDATES.join(', ')}`);
  return readFileSync(path.join(dir, 'index.js'), 'utf8');
}
