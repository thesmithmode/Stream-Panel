import { ReadCache } from '../dist/apps/daemon/src/read-cache.js';
const cache = new ReadCache();
let loads = 0;
try {
  const first = await cache.read('diagnostic', async () => ++loads);
  const repeated = await cache.read('diagnostic', async () => ++loads);
  if (first !== 1 || repeated !== 1 || loads !== 1) throw new Error('LOCAL_CACHE_HIT_NOT_VERIFIED');
  cache.invalidate();
  if ((await cache.read('diagnostic', async () => ++loads)) !== 2) throw new Error('LOCAL_CACHE_INVALIDATION_FAILED');
  console.log('Local application cache: hit and mutation invalidation verified');
} finally {
  cache.close();
}
