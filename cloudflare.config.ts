import { bindings, defineConfig } from 'cf/config';
import database from './database.json' with { type: 'json' };

export default defineConfig(({ mode }) => {
  // Local data is stored under the database ID, so `npm run dev` keeps its own.
  const id = mode === 'production' && database.liveId ? database.liveId : database.localId;
  return {
    worker: {
      name: 'image-gallery',
      compatibilityDate: '2026-09-23',
      env: {
        DB: bindings.d1({ id, name: 'image-gallery' }),
        BUCKET: bindings.r2({ name: 'image-gallery' }),
        LOGIN_LIMIT: bindings.rateLimit({ namespace: '1001', simple: { limit: 10, period: 60 } }),
      },
    },
  };
});
