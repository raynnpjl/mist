import { AsyncLocalStorage } from "node:async_hooks";
import express from "express";
import { resolve } from "node:path";
import { addonBuilder, getRouter, Manifest } from "stremio-addon-sdk";
import { Cache } from "./cache.js";
import { installationId, Accounts } from "./accounts.js";
import { directMediaProvider, STREAM_SOURCES } from "./providers.js";
import { AddonService, StreamProvider } from "./service.js";
import { HlsPlaylists } from "./hls.js";
import { defaultSettings, parseSettings, RESOLUTIONS, Settings } from "./settings.js";
import { accessGate } from "./access.js";
import { observeLoading } from "./loading.js";

export const manifest: Manifest & { stremioAddonsConfig: { issuer: string; signature: string } } = {
  id: "org.mist.chinese", version: "1.5.8", name: "Mist",
  description: "HTTP Addon for chinese content",
  stremioAddonsConfig: {
    issuer: "https://stremio-addons.net",
    signature: "eyJhbGciOiJkaXIiLCJlbmMiOiJBMTI4Q0JDLUhTMjU2In0..DR7JuNucW3enoPVljnZzog.En6KpQ_KuEr3RJnxcdTaGzjHLATNm5GGnlqDNQwH5shzRQbxO-HDwkHntvXKW07vowSEL9jjSczmZ_cFMh7-oPuLreMtb2gPFY2gvxPxmP4jocVaz6f0VF2_LEfE_w-R.g0ERoiqMTnqK-txFWOZNsg"
  },
  types: ["movie", "series"],
  resources: [{ name: "stream", types: ["movie", "series"], idPrefixes: ["tt", "tmdb:"] }],
  catalogs: [], behaviorHints: { configurable: true }
};

function manifestFor(req: express.Request): Manifest {
  return { ...manifest, logo: `${req.protocol}://${req.get("host")}/assets/icon.png` };
}

export function createApp(installations: Accounts, createService: (key: string, settings: Settings) => AddonService,
  providers: StreamProvider[], playlists: HlsPlaylists, encryptionKey: string, directPlaylists?: HlsPlaylists) {
  const routers = new Cache<ReturnType<typeof getRouter>>(512);
  const streamRequest = new AsyncLocalStorage<AbortSignal>();
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use((_req, res, next) => { res.set("Referrer-Policy", "no-referrer"); next(); });
  app.use("/assets", express.static(resolve(__dirname, "../public"), { index: false }));
  app.get(["/", "/configure", "/:installation/configure"], (_req, res) => res.set("Cache-Control", "no-store")
    .sendFile(resolve(__dirname, "../public/index.html")));
  app.get("/health", (_req, res) => res.set("Cache-Control", "no-store").json({ status: "ok",
    providers: providers.map(p => p.status()) }));
  app.get("/manifest.json", (req, res) => res.set("Access-Control-Allow-Origin", "*").json({ ...manifestFor(req),
    resources: [], behaviorHints: { configurable: true, configurationRequired: true } }));

  app.use("/api", express.json({ limit: "2kb" }), (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const origin = req.method === "GET" ? undefined : req.get("Origin");
    try { if (origin && new URL(origin).host !== req.get("host")) { res.status(403).json({ error: "Use the Mist configuration page" }); return; } }
    catch { res.status(403).json({ error: "Invalid origin" }); return; }
    next();
  });
  app.use("/api", accessGate(installations, encryptionKey));
  app.use("/api/installations/:installation", (req, res, next) => {
    if (req.params.installation !== res.locals.account.installation) { res.status(404).json({ error: "Installation not found" }); return; }
    next();
  });

  app.post("/api/configure", async (req, res, next) => {
    const key = typeof req.body?.apiKey === "string" ? req.body.apiKey.trim() : "";
    if (!/^[a-f0-9]{32}$/i.test(key)) { res.status(400).json({ error: "Enter a valid TMDB v3 API key (32 hexadecimal characters)" }); return; }
    const id = res.locals.account.installation as string;
    try {
      if (req.body.installation !== undefined && req.body.installation !== id) {
        res.status(404).json({ error: "Installation not found" }); return;
      }
      try { await createService(key, defaultSettings()).authenticate(); }
      catch (error) {
        const invalid = error instanceof Error && /HTTP 401/.test(error.message);
        res.status(invalid ? 400 : 502).json({ error: invalid ? "TMDB rejected this API key" : "Could not verify the key with TMDB. Try again." });
        return;
      }
      const installation = await installations.save(key, id);
      res.json({ installation, manifestPath: `/${installation}/manifest.json` });
    } catch (error) { next(error); }
  });

  app.get("/api/installations/:installation", async (req, res, next) => {
    try {
      const id = req.params.installation;
      const installation = await installations.get(id);
      if (!installation) { res.status(404).json({ error: "Installation not found" }); return; }
      res.json({ installation: id, manifestPath: `/${id}/manifest.json`, settings: installation.settings,
        providers: STREAM_SOURCES.map(source => ({ id: source.id, name: source.name })), resolutions: RESOLUTIONS });
    } catch (error) { next(error); }
  });

  app.put("/api/installations/:installation/settings", async (req, res, next) => {
    try {
      const id = req.params.installation;
      if (!await installations.get(id)) { res.status(404).json({ error: "Installation not found" }); return; }
      const settings = parseSettings(req.body);
      if (!settings) { res.status(400).json({ error: "Select at least one valid source and resolution, and a lookup time from 1 to 10 seconds" }); return; }
      await installations.saveSettings(id, settings);
      res.json({ settings });
    } catch (error) { next(error); }
  });

  app.get("/api/installations/:installation/status", async (req, res, next) => {
    try {
      if (!await installations.get(req.params.installation)) { res.status(404).json({ error: "Installation not found" }); return; }
      res.json({ providers: await Promise.all(providers.map(async provider => ({ id: provider.source.id,
        name: provider.source.name, ...await provider.check() }))) });
    } catch (error) { next(error); }
  });

  const addPlaylistRoute = (playback: HlsPlaylists) => app.get(`/:installation/${playback.path}/:token.m3u8`, async (req, res, next) => {
    try {
      const id = req.params.installation;
      if (!await installations.get(id)) { next(); return; }
      const source = playback.source(req.params.token, id);
      if (!source) { res.status(400).json({ error: "Invalid playlist link" }); return; }
      res.set({ "Access-Control-Allow-Origin": "*", "Cache-Control": "private, no-store" });
      const disconnect = new AbortController();
      const abort = () => disconnect.abort();
      res.once("close", abort);
      try {
        if (res.destroyed) return;
        const body = await observeLoading(() => playback.read(source, id, `${req.protocol}://${req.get("host")}`, disconnect.signal), "playback-playlist");
        res.type("application/vnd.apple.mpegurl").send(body);
      } catch (error) {
        if (disconnect.signal.aborted) return;
        // A CDN can reject server requests while still allowing native players.
        const status = error instanceof Error ? error.message.match(/^Playlist HTTP (\d{3})$/)?.[1] : undefined;
        const reason = status ? `upstream-http-${status}` :
          error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name) ? "upstream-timeout" :
          error instanceof TypeError && error.message === "fetch failed" ? "upstream-network-error" : "playlist-processing-error";
        res.set({ "X-Mist-HLS-Repair": "bypassed", "X-Mist-HLS-Error": reason });
        console.warn("[Mist HLS] Repair bypassed", { reason });
        res.redirect(307, source);
      } finally { res.off("close", abort); }
    } catch (error) { next(error); }
  });
  addPlaylistRoute(playlists);
  if (directPlaylists) addPlaylistRoute(directPlaylists);

  app.use("/:installation", async (req, res, next) => {
    const id = req.params.installation;
    if (!installationId.test(id)) { next(); return; }
    try {
      const installation = await installations.get(id);
      if (!installation) { next(); return; }
      const installedManifest = manifestFor(req);
      const router = await routers.get(`${id}:${installation.revision}:${installedManifest.logo}`, 6 * 60 * 60_000, async () => {
        const service = createService(installation.apiKey, installation.settings);
        const builder = new addonBuilder(installedManifest);
        builder.defineStreamHandler(async args => ({ streams: (await observeLoading(() => service.streams(args.type, args.id, streamRequest.getStore()))).map(stream => {
          if (!/\.m3u8$/i.test(new URL(stream.url).pathname)) return stream;
          const playback = directPlaylists && stream.behaviorHints.bingeGroup.startsWith(`mist:${directMediaProvider}:`)
            ? directPlaylists : playlists;
          const url = playback.url(stream.url, id, new URL(installedManifest.logo!).origin);
          if (!playback.hasInsertedAdWarning(stream.url, id)) return { ...stream, url };
          const [title, ...details] = stream.description.split("\n");
          return { ...stream, url, description: [title, "Ad: Inserted", ...details].join("\n") };
        }) }));
        return getRouter(builder.getInterface());
      });
      if (!req.path.startsWith("/stream/")) {
        res.set("Cache-Control", "private, no-store");
        router(req, res, next);
        return;
      }
      if (res.destroyed) return;
      res.set("Cache-Control", "private, max-age=30");
      const disconnect = new AbortController();
      res.once("close", () => disconnect.abort());
      streamRequest.run(disconnect.signal, () => router(req, res, next));
    } catch (error) { next(error); }
  });
  app.use((_req, res) => res.status(404).json({ error: "Not found. Configure Mist at /configure." }));
  app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.type === "entity.too.large" ? 413 : error.type === "entity.parse.failed" ? 400 : 500)
      .json({ error: "Request failed" });
  });
  return app;
}
