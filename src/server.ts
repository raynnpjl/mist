import "./env.js";
import { createApp } from "./app.js";
import { createProviders, directMediaProvider, loadSources } from "./providers.js";
import { AddonService } from "./service.js";
import { MetadataResolver } from "./metadata.js";
import { Accounts } from "./accounts.js";
import { HlsPlaylists } from "./hls.js";
import { MediaInspector } from "./media.js";
import { createMediaNetwork } from "./media-network.js";
import { MkvDrama } from "./mkvdrama.js";
import { MkvHeaderInspector, mkvHeaderProbe } from "./mkv-metadata.js";
import { DiscoveryStore } from "./discovery-cache.js";
import { takeProbeMetrics } from "./loading.js";
import { ProbeScheduler, probeConfig } from "./probe-scheduler.js";
import { Pool } from "./cache.js";

const port = Number(process.env.PORT || 7000);
const timeout = Number(process.env.UPSTREAM_TIMEOUT_MS || 8000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535");
if (!Number.isInteger(timeout) || timeout < 100 || timeout > 30000) throw new Error("UPSTREAM_TIMEOUT_MS must be between 100 and 30000");
async function main() {
  const config = probeConfig(process.env);
  const scheduler = new ProbeScheduler(config.processes, config.queued);
  const sources = loadSources();
  const media = createMediaNetwork(process.env, scheduler);
  const directMedia = process.env.MEDIA_PROXY_URL?.trim() && sources.some(source => source.id === directMediaProvider)
    ? createMediaNetwork(process.env, scheduler, true) : undefined;
  const installations = await Accounts.open();
  await installations.check();
  const discovery = new DiscoveryStore();
  const providers = [...createProviders(sources, fetch, timeout), new MkvDrama(undefined, undefined, discovery)];
  const mkvHeaders = new MkvHeaderInspector(undefined, mkvHeaderProbe(scheduler), undefined, discovery, config.cacheBytes / 8);
  const pool = new Pool(8);
  const encryptionKey = process.env.MIST_ENCRYPTION_KEY!;
  const mediaPath = (network: ReturnType<typeof createMediaNetwork>, bytes: number, path?: "hls-direct") => ({
    inspector: new MediaInspector(network.fetcher, network.probe, undefined,
      { playlists: network.playlists, lightweight: true, sampleProbe: network.sampleProbe, cacheBytes: bytes * 3 / 8, pool }),
    playlists: new HlsPlaylists(encryptionKey, network.fetcher, network.segmentProbe,
      { playlists: network.playlists, ttlMs: config.analysisTtlMs, cacheBytes: bytes / 2, path })
  });
  const directBytes = directMedia ? config.cacheBytes / Math.max(2, sources.length) : 0;
  const primary = mediaPath(media, config.cacheBytes - directBytes);
  const direct = directMedia ? mediaPath(directMedia, directBytes, "hls-direct") : undefined;
  const server = createApp(installations, (key, settings) => new AddonService(
    settings.sourceOrder.filter(id => settings.sources.includes(id)).flatMap(id => providers.filter(provider => provider.source.id === id)),
    new MetadataResolver(fetch, key, timeout), fetch,
    primary.inspector, settings.resolutions, mkvHeaders, settings.resolutionFirst, settings.inspectionTimeoutMs,
    settings.includeEpisodeExtras, direct?.inspector), providers, primary.playlists, encryptionKey, direct?.playlists)
    .listen(port, process.env.HOST || "0.0.0.0", () => console.log(`Mist setup: http://localhost:${port}/configure`));
  server.requestTimeout = 60_000;
  const metrics = setInterval(() => {
    const snapshot = takeProbeMetrics();
    if (Object.keys(snapshot.counters).length || Object.keys(snapshot.stages).length ||
      Object.values(snapshot.depths).some(depth => depth > 0)) console.info(JSON.stringify({ event: "mist.probe-work", ...snapshot }));
  }, 60_000);
  metrics.unref();
  function shutdown() {
    server.close(() => { Promise.all([media.close(), directMedia?.close()]).then(() => process.exit(0), () => process.exit(1)); });
    setTimeout(() => process.exit(1), 10_000).unref();
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
