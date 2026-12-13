import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { APP_ROOT_DIR, DATA_DIR_RESOLUTION } from './server/appPaths.ts';
import { closeDb, getDb } from './server/db.ts';
import { initializeProfilesAndMigrateIfNeeded } from './server/profiles.ts';
import { createApiRouter } from './server/routes.ts';
import { recoverInterruptedUpdateIfNeeded } from './server/updateRecovery.ts';

async function startServer() {
  // 1. Check for an interrupted update before touching SQLite databases
  const recovery = recoverInterruptedUpdateIfNeeded();
  if (recovery.recovered) {
    console.warn(`[My GPT Archive] ${recovery.reason}`);
  }

  // 2. Run safe non-destructive migration (if legacy archive exists) & open default profile DB
  const appSettings = initializeProfilesAndMigrateIfNeeded();
  getDb(appSettings.default_profile_id);

  const app = express();
  app.use(express.json({ limit: '50mb' }));

  let server: ReturnType<typeof app.listen> | null = null;
  let shuttingDown = false;
  const gracefulShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    closeDb();
    if (server) {
      try {
        server.closeAllConnections?.();
      } catch {
        // ignore if unsupported
      }
      server.close(() => {
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 1500).unref?.();
    } else {
      process.exit(0);
    }
  };

  app.use('/api', createApiRouter(gracefulShutdown));

  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(APP_ROOT_DIR, 'dist');

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      root: APP_ROOT_DIR,
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const PORT = Number(process.env.PORT || 3000);
  server = app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `My GPT Archive listening on http://localhost:${PORT} (data: ${DATA_DIR_RESOLUTION.dataRootDir})`
    );
  });

  process.on('SIGINT', gracefulShutdown);
  process.on('SIGTERM', gracefulShutdown);
}

startServer().catch((err) => {
  console.error('Failed to start My GPT Archive server:', err);
  process.exit(1);
});
