// Netlify Server entry for FreeLLMAPI.
//
// Runs the same Express app as `server/src/index.ts`, adapted to Netlify:
// - The filesystem is read-only except /tmp, so the SQLite database lives at
//   /tmp/freeapi.db and is restored from / backed up to Netlify Blobs
//   (encrypted with ENCRYPTION_KEY), because /tmp is wiped whenever the
//   instance scales to zero or is replaced.
// - The built dashboard (client/dist) is served by Netlify's CDN, so the app
//   only handles the API surfaces (/api, /v1, /v1beta, /mcp, probes).
// - Netlify owns the HTTP listener and shutdown, so we export an un-listened
//   http.Server and flush the database in an onShutdown hook instead of
//   calling process.exit.
import http from 'node:http';
import { onShutdown } from '@netlify/server';

process.env.NODE_ENV ??= 'production';
process.env.FREEAPI_DB_PATH ??= '/tmp/freellmapi/freeapi.db';
process.env.FREEAPI_DB_BACKUP_TARGET ??= 'netlify-blobs:freellmapi-db/freeapi.db.bak';
// Back up often: an idle instance stops after ~5 minutes.
process.env.FREEAPI_DB_BACKUP_INTERVAL_MS ??= '60000';
// Netlify's edge sits in front of the server; trust one hop so rate limits and
// logs see the real client IP.
process.env.TRUST_PROXY ??= '1';

const [{ createApp }, db, health, proxy, catalog, cooldown, modelProbe, customSync, discovery, safety, sched, cfgMod, declarative, backup, backups, auth, setupCode, overrides, redaction, ratelimit, cache, nodeSqlite] =
  await Promise.all([
    import('../../server/src/app.js'),
    import('../../server/src/db/index.js'),
    import('../../server/src/services/health.js'),
    import('../../server/src/lib/proxy.js'),
    import('../../server/src/services/catalog-sync.js'),
    import('../../server/src/services/cooldown-probe.js'),
    import('../../server/src/services/model-probe.js'),
    import('../../server/src/services/custom-model-sync.js'),
    import('../../server/src/services/builtin-model-discovery.js'),
    import('../../server/src/lib/process-safety-net.js'),
    import('../../server/src/lib/scheduler.js'),
    import('../../server/src/lib/config.js'),
    import('../../server/src/services/declarative-config.js'),
    import('../../server/src/lib/db-backup.js'),
    import('../../server/src/services/backups.js'),
    import('../../server/src/services/auth.js'),
    import('../../server/src/lib/setup-code.js'),
    import('../../server/src/services/model-weight-overrides.js'),
    import('../../server/src/lib/log-redaction.js'),
    import('../../server/src/services/ratelimit.js'),
    import('../../server/src/services/cache.js'),
    import('../../server/src/db/node-sqlite.js'),
  ]);

redaction.installLogRedaction();
safety.installProcessSafetyNet();

const config = cfgMod.loadConfig();
// The CDN serves the dashboard; see netlify.toml for SPA routes.
config.serveStaticAssets = false;
const dbPath = config.dbPath!;

await backup.restoreDbBackupIfNeeded(dbPath);
// Built-in node:sqlite (Node 22.13+) — no native addon to bundle.
db.initDb(dbPath, { factory: nodeSqlite.nodeSqliteFactory });
declarative.applyDeclarativeConfigFromEnv();
overrides.warnOnRoutingOverrideDrift();
cache.loadCacheFromDb();
ratelimit.cleanupExpiredCooldowns();
if (auth.userCount() === 0) setupCode.generateSetupCode();
proxy.restoreProxySettings();

const app = createApp(config);
const scheduler = new sched.NodeScheduler();

health.startHealthChecker(scheduler);
catalog.startCatalogSync(scheduler);
cooldown.startCooldownProbe(scheduler);
modelProbe.startModelProbe(scheduler);
backup.startDbBackupPump(db.getDb(), scheduler, dbPath);
backups.startBackupScheduler(scheduler);
customSync.startCustomModelSync(db.getDb(), scheduler);
discovery.startBuiltinModelDiscovery(db.getDb(), scheduler);

onShutdown(async ({ drained }) => {
  await drained;
  try {
    await backup.backupDbNow(db.getDb(), dbPath);
  } catch (err) {
    console.error(`[db-backup] final backup failed: ${err instanceof Error ? err.message : err}`);
  }
  try {
    db.getDb().close?.();
  } catch {
    // already closed
  }
});

const server = http.createServer(app);
server.keepAliveTimeout = 75_000;
server.headersTimeout = 76_000;

export default server;
