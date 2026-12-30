// Where the strategy SDK lives. In the image it is copied to /app/strategy-sdk
// by scripts/build-images.sh; in the repo it is shared/strategy-sdk.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

const CANDIDATES = [
  process.env.STRATEGY_SDK_DIR,
  path.resolve(here, '../../../strategy-sdk'),
  path.resolve(here, '../../../../../shared/strategy-sdk'),
].filter(Boolean);

export function sdkDir() {
  const found = CANDIDATES.find((dir) => existsSync(path.join(dir, 'index.d.ts')));
  if (!found) throw new Error(`strategy SDK not found; looked in ${CANDIDATES.join(', ')}`);
  return found;
}
