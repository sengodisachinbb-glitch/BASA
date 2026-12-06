import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { config, isOriginAllowed, WEB_APP_ROOT, WEB_DIST_DIR } from './config.js';
import { getDb, saveDatabaseSync } from './db/database.js';
import { attachListenTogether } from './listenTogether/routes.js';
import { resolveUser } from './middleware/auth.js';
import { createAuthRouter } from './routes/auth.js';
import { createCanvasRouter } from './routes/canvas.js';
import { createIntegrationsRouter } from './routes/integrations.js';
import { createLibraryRouter } from './routes/library.js';
import { createLyricsRouter } from './routes/lyrics.js';
import { createPreferencesRouter } from './routes/preferences.js';
import { createReplayRouter } from './routes/replay.js';
import { createSourcesRouter } from './routes/sources.js';
import { createYtMusicRouter } from './routes/ytmusic.js';

const IS_DEV = process.argv.includes('--dev') || (!config.isProd && !fs.existsSync(path.join(WEB_DIST_DIR, 'index.html')));

export async function createBasaServer({ dev = IS_DEV, attachHmr = dev } = {}) {
  const db = await getDb();

  const app = express();
  const httpServer = http.createServer(app);

  app.disable('x-powered-by');
  if (config.isProd || config.jam.trustProxy) {
    app.set('trust proxy', 1);
  }
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(
    cors({
      origin(origin, cb) {
        return cb(null, isOriginAllowed(origin));
      },
      credentials: true,
      exposedHeaders: ['X-Basa-Client', 'X-Basa-Itag', 'X-Basa-Bitrate', 'X-Basa-Sample-Rate', 'X-Basa-Bit-Depth', 'X-Basa-Codec', 'X-Basa-Loudness-Db'],
    }),
  );

  // Higher limit strictly for backup & Takeout history imports
  app.use('/api/replay/backup/import', express.json({ limit: '15mb' }));
  app.use('/api/integrations/google/takeout', express.json({ limit: '25mb' }));
  app.use(express.json({ limit: '2mb' }));

  app.get('/healthz', (_req, res) => res.json({ ok: true, service: 'basa-web', serverMs: Date.now() }));
  app.get('/api/health', (_req, res) =>
    res.json({
      ok: true,
      service: 'basa-web',
      version: '2.0.0',
      mode: dev ? 'development' : 'production',
      serverMs: Date.now(),
    }),
  );

  app.use('/api', resolveUser);

  // Mount Listen Together server routes + /ws/parties/:code WebSocket
  const listenTogether = attachListenTogether(app, httpServer);

  const integrationsRouter = createIntegrationsRouter();
  // Support clean OAuth callback URLs at both /api/auth/:provider/callback and /api/integrations/:provider/callback
  app.use('/api/auth/google', (req, res, next) => integrationsRouter({ ...req, url: `/google${req.url}`, originalUrl: req.originalUrl }, res, next));
  app.use('/api/auth/spotify', (req, res, next) => integrationsRouter({ ...req, url: `/spotify${req.url}`, originalUrl: req.originalUrl }, res, next));

  app.use('/api/auth', createAuthRouter());
  app.use('/api/preferences', createPreferencesRouter());
  app.use('/api/library', createLibraryRouter());
  app.use('/api/replay', createReplayRouter());
  app.use('/api/ytmusic', createYtMusicRouter());
  app.use('/api/lyrics', createLyricsRouter());
  app.use('/api/sources', createSourcesRouter());
  app.use('/api/canvas', createCanvasRouter());
  app.use('/api/integrations', integrationsRouter);

  // Error handler for API routes (prevents silent crashes on malformed JSON or multer limits)
  app.use('/api', (err, _req, res, _next) => {
    const status = err?.status || err?.statusCode || 400;
    res.status(status).json({ error: err?.code || 'bad_request', message: err?.message || 'Request failed' });
  });

  if (dev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      root: WEB_APP_ROOT,
      configFile: path.join(WEB_APP_ROOT, 'vite.config.ts'),
      server: {
        middlewareMode: true,
        hmr: attachHmr ? { server: httpServer } : false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
    httpServer.on('close', () => { void vite.close(); });
  } else {
    app.use(
      express.static(WEB_DIST_DIR, {
        setHeaders(res, filePath) {
          if (filePath.endsWith('sw.js') || filePath.endsWith('manifest.webmanifest') || filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      }),
    );
    app.get('*', (req, res) => {
      const indexHtml = path.join(WEB_DIST_DIR, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.setHeader('Cache-Control', 'no-cache');
        return res.sendFile(indexHtml);
      }
      if (req.path === '/') {
        return res.json({
          ok: true,
          service: 'basa-api',
          version: '2.0.0',
          mode: 'backend-only',
          frontendUrl: config.frontendUrl || null,
        });
      }
      if (config.frontendUrl && config.frontendUrl !== config.publicBaseUrl) {
        return res.redirect(`${config.frontendUrl}${req.originalUrl}`);
      }
      res.status(503).send('BASA frontend bundle not built on this server. Set FRONTEND_URL or run `npm run build`.');
    });
  }

  return { app, httpServer, db, listenTogether };
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isEntrypoint) {
  createBasaServer()
    .then(({ httpServer, db }) => {
      httpServer.listen(config.port, '0.0.0.0', () => {
        console.log(`\n  BASA 2.0 Web Application (${IS_DEV ? 'development' : 'production'})`);
        console.log(`  Origin:  ${config.publicBaseUrl || `http://localhost:${config.port}`}`);
        console.log(`  DB:      ${config.dbPath}`);
        console.log(`  Mode:    Unified Express + Listen Together WS + ${IS_DEV ? 'Vite HMR' : 'Static Dist'}\n`);
      });

      const shutdown = () => {
        saveDatabaseSync(db);
        httpServer.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 2500).unref();
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[server] Fatal startup error:', err);
      process.exit(1);
    });
}
