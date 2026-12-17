import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { Hono } from "hono";
import {
  ACCOUNT,
  PROFILE,
  resetDb,
  closeDb,
  seedCategories,
  seedItems,
  seedTmdb,
  seedProgrammes,
  groupAndFilter,
  knowChannels,
  leaveUnknown,
  contentOfKey,
} from "@/test/db";
import { setSecretsForTests } from "@/config";
import { isOurs, itemById, launch, profileById, recordMeasure } from "@/catalog";
import { runAll, runNaming } from "@/catalog";
import { startRun } from "@/catalog/journal";
import { withCatalogLock } from "@/catalog/lock";
import { db, schema, variants as vr, titleContent } from "@/db";
import { eq } from "drizzle-orm";
import { getSettings } from "@/config";
import { setFavorite, setProgress, listProgress } from "@/player";
import { admin } from "..";
import { app as server } from "@/app";

/** `launch` is the real one unless a test answers in its place: no pipeline runs from here. */
vi.mock("@/catalog", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/catalog")>();
  return { ...mod, launch: vi.fn(mod.launch) };
});

/** The admin as `app.ts` mounts it. Every page is rendered once: a JSX error surfaces as a 500 here. */
const app = new Hono().route("/admin", admin);
let cookie = "";
let matrixId = 0;
const call = (path: string, init: RequestInit = {}) => app.request(path, { ...init, headers: { cookie, ...(init.headers ?? {}) } });
const post = (path: string, fields: Record<string, string>) =>
  call(path, {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://localhost" },
  });
/** The flash message a redirect carries (`?ok=` / `?err=`, form-encoded). */
const flash = (r: Response) => decodeURIComponent(r.headers.get("location")!.replace(/\+/g, " "));
/** A page, checked against the admin's CSP (`script-src 'self'`): no inline handler, no script from elsewhere. */
const html = async (path: string) => {
  const r = await call(path);
  expect(r.status, path).toBe(200);
  const text = await r.text();
  expect(text, path).not.toMatch(/\s(on[a-z]+|hx-on[:-][\w:-]*)=/i);
  expect(text, path).not.toMatch(/<script(?![^>]*\ssrc="\/admin\/assets\/)[^>]*>/);
  expect(text, path).not.toContain("javascript:");
  return text;
};

beforeAll(async () => {
  await resetDb();
  await seedCategories([
    { kind: "vod", xtreamId: "10", name: "|FR| FILMS" },
    { kind: "live", xtreamId: "20", name: "FRANCE | TV" },
  ]);
  await seedTmdb("movie", 603, { title: "Matrix", release_date: "1999-03-31", genres: [{ id: 878, name: "Science-Fiction" }] });
  const items = await seedItems([
    { kind: "vod", upstreamId: "1", name: "|FR| Matrix (4K)", cat: "10", tmdbId: 603, matchStatus: "matched" },
    { kind: "vod", upstreamId: "2", name: "|FR| Matrix (VOST)", cat: "10", tmdbId: 603, matchStatus: "matched" },
    { kind: "live", upstreamId: "100", name: "|FR| TF1 HD", cat: "20" },
    { kind: "live", upstreamId: "101", name: "|IT| BELLA RADIO", section: "|IT| ITALIA |IT|" },
  ]);
  matrixId = items[0].id;
  await runNaming(); // what the source step does after the import
  await knowChannels(); // what the enrich step does with a reference that knows them
  expect(await runAll("manual", "group")).toBe(true); // group → filters, journalled: /admin/tasks has a row
});
afterAll(closeDb);

describe("admin", () => {
  it("redirects to the login page, keeping the pairing target", async () => {
    expect((await call("/admin")).headers.get("location")).toBe("/admin/login");
    expect((await call("/admin/pair/K7Q4MZ")).headers.get("location")).toBe("/admin/login?next=%2Fadmin%2Fpair%2FK7Q4MZ");
    expect((await call("/admin/login")).status).toBe(200);
  });

  it("refuses a form post from another origin", async () => {
    const r = await call("/admin/login", {
      method: "POST",
      body: new URLSearchParams({ password: "test" }),
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://evil.test" },
    });
    expect(r.status).toBe(403);
    // Whatever the body says it is, or without any Content-Type at all.
    const bare = (headers: Record<string, string>) =>
      call("/admin/menu", { method: "POST", body: new Uint8Array([110, 101, 120, 116]), headers });
    expect((await bare({ origin: "http://evil.test" })).status).toBe(403);
    expect((await bare({ "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await bare({ origin: "http://evil.test", "content-type": "application/json" })).status).toBe(403);
    expect((await call("/admin/menu", { method: "DELETE", headers: { origin: "http://evil.test" } })).status).toBe(403);
    // The same site without a Content-Type goes on to the login guard.
    expect((await bare({ origin: "http://localhost" })).status).toBe(302);
  });

  it("logs in with the admin e-mail and password", async () => {
    const bad = await post("/admin/login", { email: "admin@kanstrimi.test", password: "nope" });
    expect(bad.headers.get("location")).toContain("e=bad");
    const wrongEmail = await post("/admin/login", { email: "someone@else.test", password: "test" });
    expect(wrongEmail.headers.get("location")).toContain("e=bad");
    const noEmail = await post("/admin/login", { password: "test" });
    expect(noEmail.headers.get("location")).toContain("e=bad");
    const ok = await post("/admin/login?next=/admin/profiles", { email: " Admin@Kanstrimi.test ", password: "test" });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("/admin/profiles");
    cookie = ok.headers.get("set-cookie")!.split(";")[0];
    expect(cookie).toMatch(/^kanstrimi_admin=/);
  });

  it("renders every page", async () => {
    expect(await html("/admin")).toContain("Tableau de bord");
    // « Catalogue » by default: the app's shelves, folded, each title leading to its content's page.
    const shelves = await html("/admin/catalog?kind=vod");
    expect(shelves).toContain("Science-Fiction"); // a genre shelf
    const genre = await html("/admin/catalog/shelf?kind=vod&shelf=genre%3Ascience-fiction");
    expect(genre).toContain(`/admin/content/k/${encodeURIComponent("tmdb:movie:603")}`);
    expect(genre).toContain("Variantes");
    expect((await call("/admin/catalog/shelf?kind=vod&shelf=nope")).status).toBe(404);
    expect((await call("/admin/catalog/shelf?kind=live&shelf=recent")).status).toBe(404);
    expect(await html("/admin/catalog?kind=series")).toContain("Catalogue");
    expect(await html("/admin/catalog?kind=live")).toContain('id="live-tree"');
    // The Xtream view is gone: its old links land on the screen of the kind.
    expect(await html("/admin/catalog?kind=vod&view=xtream&cat=10")).toContain("Science-Fiction");
    expect((await call("/admin/catalog/items?kind=vod&cat=10")).status).toBe(404);
    // The search reads the contents; a wrong query says why instead of failing.
    expect(await html("/admin/catalog?kind=vod&q=visible%3Anon")).toContain("Aucun contenu"); // nothing hidden
    // What the providers say of a stream is searched on the streams' screen, not here.
    const stream = await html("/admin/catalog?kind=vod&q=matrix%20%26%26%20xtream.nom%3Avost");
    expect(stream).toContain("xtream.nom est un mot de flux");
    expect(stream).not.toContain("Mots d&#39;un flux"); // nor does the help list them
    expect(stream).toContain('href="/admin/streams"');
    expect(await html("/admin/catalog?kind=vod&q=tmdb%3Apeut-etre")).toContain("tmdb vaut oui, non ou attente");
    expect(await html("/admin/catalog?kind=vod")).not.toContain('name="view"');
    expect(await html("/admin/catalog?kind=live")).toContain("Rechercher : tf1, thème:sport"); // examples of the kind
    expect(await html("/admin/catalog?kind=vod&q=genr%3Ascience")).toContain("voulais-tu genre");
    const found = await html("/admin/catalog?kind=vod&q=tmdb%3Aoui%20%26%26%20matrix");
    expect(found).toContain(`/admin/content/k/${encodeURIComponent("tmdb:movie:603")}`);
    expect(found).toContain("1 contenu pour");
    expect(await html("/admin/catalog?kind=vod&q=genre%3A%3E5")).toContain("pas un nombre");
    expect(await html("/admin/catalog?kind=vod&q=zzz")).toContain("Aucun contenu");
    expect(await html("/admin/catalog/found?kind=vod&q=matrix&n=0")).toContain("Matrix");
    // What Claude read of a title stands under it; « ia:oui » finds its streams on the streams' screen.
    const matrixTitle = eq(schema.catalogTitles.key, "tmdb:movie:603");
    expect(await html("/admin/streams?kind=vod&q=ia%3Aoui")).toContain("Aucun flux");
    await db
      .update(schema.catalogTitles)
      .set({ aiKind: "movie", aiTitle: "The Matrix", aiYear: 1999, aiAskedAt: new Date() })
      .where(matrixTitle);
    const read = await html("/admin/catalog?kind=vod&q=matrix");
    expect(read).toContain("1 contenu pour");
    expect(read).toContain("Claude : « The Matrix » 1999");
    expect(await html("/admin/catalog/found?kind=vod&q=matrix&n=0")).toContain("Claude : « The Matrix » 1999");
    expect(await html("/admin/streams?kind=vod&q=ia%3Aoui")).toContain("2 flux pour");
    await db.update(schema.catalogTitles).set({ aiKind: null, aiTitle: null, aiYear: null, aiAskedAt: null }).where(matrixTitle);
    // An entry opens on its content's page, itself unfolded among the others.
    const toContent = (await call(`/admin/item/${matrixId}`)).headers.get("location")!;
    expect(toContent).toMatch(new RegExp(`^/admin/content/\\d+\\?v=${matrixId}#variant-${matrixId}$`));
    const sheet = await html(toContent);
    expect(sheet).toContain("Afficher le JSON brut");
    expect(sheet).toContain("2 variantes");
    expect(sheet).toContain("Séparer");
    expect((await call(`/admin/content/k/${encodeURIComponent("tmdb:movie:603")}`)).headers.get("location")).toBe(toContent.split("?")[0]);
    expect((await call("/admin/content/k/nope")).status).toBe(404);
    expect((await call("/admin/content/999999")).status).toBe(404);
    expect(await html("/admin/profiles")).toContain("Hakim");
    expect(await html(`/admin/profiles/${PROFILE}`)).toContain("tout est vu");
    expect((await call("/admin/profiles/999")).status).toBe(404);
    const devices = await html("/admin/devices");
    expect(devices).toContain("Aucun appareil");
    expect(devices).toContain("Alertes envoyées");
    expect(devices).toContain("APNS_KEY_ID"); // the hint when APNs is not configured
    const logs = await html("/admin/tasks");
    expect(logs).toContain("Groupement"); // the lone step run of beforeAll
    expect(logs).toContain("Traitement complet");
    expect(logs).toContain("Jamais lancé");
    expect(logs).not.toContain('id="jobs-status"'); // the cards tell what runs, no second status above them
    expect(await html("/admin/tasks/card/epg")).toContain('id="task-epg"');
    expect((await call("/admin/tasks/card/nope")).status).toBe(404);
    const runId = /href="\/admin\/tasks\/(\d+)"/.exec(logs)![1];
    expect(await html(`/admin/tasks/${runId}`)).toContain("── group : terminé");
    expect((await call(`/admin/tasks/${runId}/raw`)).headers.get("content-disposition")).toContain(".log");
    expect((await call("/admin/tasks/999999")).status).toBe(404);
    // A run left « running » (its end never written): « Arrêter » closes it as killed.
    const stuck = await startRun("pipeline", "manual");
    expect(await html(`/admin/tasks/${stuck.id}`)).toContain(`/admin/tasks/${stuck.id}/kill`);
    expect(await html("/admin/tasks/card/pipeline")).not.toContain("hx-get"); // shown running, but nothing runs it: no polling
    expect(flash(await post(`/admin/tasks/${stuck.id}/kill`, {}))).toContain("Passage marqué arrêté");
    const stopped = await html(`/admin/tasks/${stuck.id}`);
    expect(stopped).toContain("Arrêté");
    expect(stopped).not.toContain(`/admin/tasks/${stuck.id}/kill`);
    expect(flash(await post(`/admin/tasks/${stuck.id}/kill`, {}))).toContain("n'est plus en cours");
    expect((await post("/admin/tasks/999999/kill", {})).status).toBe(404);
    expect(await html("/admin/epg")).toContain("Corrections du guide");
    expect(await html("/admin/epg?channel=TF1.fr")).toContain("Décalage à appliquer");
    expect(await html("/admin/epg/preview/TF1.fr?minutes=-180&pattern=*.fr")).toContain("Aperçu avec −3 h");
    // `back` lands in a link: anything outside the EPG page falls back to it.
    expect(await html("/admin/epg/preview/TF1.fr?back=%2Fadmin%2Fepg%3Fq%3Dtf1")).toContain('href="/admin/epg?q=tf1"');
    for (const bad of ["javascript:alert(1)", "https://evil.test/admin/epg", "//evil.test", "/admin/epgx"]) {
      const panel = await html(`/admin/epg/preview/TF1.fr?back=${encodeURIComponent(bad)}`);
      expect(panel, bad).toContain('href="/admin/epg"');
      expect(panel, bad).not.toContain(bad.replace(/&/g, "&amp;"));
    }
    // The environment's value, in clear; never a field the form sends back.
    setSecretsForTests({ tmdb_api_key: "s3cret" });
    const settings = await html("/admin/settings");
    expect(settings).toContain('value="s3cret"');
    expect(settings).not.toMatch(/name="tmdb_api_key"/);
    setSecretsForTests({ tmdb_api_key: "" });
    expect(await html("/admin/settings")).toContain('value="non défini"');
    // The provider accounts: the seeded one is preferred, its password in clear in its form.
    const providers = await html("/admin/providers");
    expect(providers).toContain("provider.test");
    expect(providers).toContain("préféré");
    expect(providers).toContain('value="p"');
    expect(await html("/admin/favorites")).toContain("Aucun favori");
    expect(await html("/admin/history")).toContain("En cours");
    expect(await html("/admin/caches")).toContain("Fiches TMDB");
    expect(await html("/admin/studios?q=zzz")).toContain("Aucun résultat");
    expect((await call("/admin/studios/company:424242")).status).toBe(404);
    expect((await call("/admin/studios/3")).status).toBe(404);
    expect(await html("/admin/pair/K7Q4MZ")).toContain("Code inconnu");
    // A pending code says where and when it was asked for, and whether that is the admin's own address.
    const { createPairing } = await import("@/devices");
    const asked = await createPairing("203.0.113.9");
    const pair = await html(`/admin/pair/${asked.code}`);
    expect(pair).toContain("203.0.113.9");
    expect(pair).toContain("Une autre adresse que la vôtre");
    const mine = await call(`/admin/pair/${asked.code}`, { headers: { "x-forwarded-for": "203.0.113.9" } });
    expect(await mine.text()).toContain("la même adresse que vous");
    expect(await html("/admin/jobs/status")).toContain("Aucun job en cours");
    expect(await html("/admin/tasks")).toContain('name="from"');
    expect((await call("/admin/item/999999")).status).toBe(404);
    expect((await call("/admin/dev/reload?boot=x")).status, "dev reload is off without DEV_PASSWORD").toBe(404);
    const fold = await post("/admin/menu", { next: "/admin/catalog?kind=vod" });
    expect(fold.headers.get("set-cookie")).toContain("kanstrimi_menu=collapsed");
    expect(fold.headers.get("location")).toBe("/admin/catalog?kind=vod");
    expect((await post("/admin/menu", { next: "https://evil.test/" })).headers.get("location")).toBe("/admin");
  });

  it("Flux: the providers' streams in a flat list by kind, searched with their own words, each filed elsewhere from its line", async () => {
    expect(await html("/admin")).toContain('href="/admin/streams"'); // in the menu
    const live = await html("/admin/streams");
    expect(live).toContain("2 flux, par nom");
    expect(live).toContain("|FR| TF1 HD");
    expect(live).toContain("|IT| BELLA RADIO");
    expect(live).toContain("Mots du flux"); // the help of this screen: the streams' words first, without prefix
    expect(live).toContain("catalogue.thème:sport");
    const q = (query: string, kind = "vod") => `/admin/streams?kind=${kind}&q=${encodeURIComponent(query)}`;
    const vost = await html(q("matrix && nom:vost"));
    expect(vost).toContain("1 flux pour");
    expect(vost).toContain("|FR| Matrix (VOST)");
    expect(vost).not.toContain("|FR| Matrix (4K)");
    expect(vost).toContain("Matrix (1999)"); // the film it is filed under
    expect(vost).toContain("recherche TMDB"); // and how it came there
    expect(vost).toMatch(/hx-get="\/admin\/item\/\d+\/merge-form"/); // « Ranger ailleurs »
    expect(vost).toMatch(/hx-post="\/admin\/item\/\d+\/split"/); // « Détacher »
    expect(await html(q("catalogue.tmdb:oui && qualité:4k"))).toContain("|FR| Matrix (4K)");
    expect(await html(q("zzz"))).toContain("Aucun flux");
    expect(await html(q("genre:x"))).toContain("voulais-tu catalogue.genre"); // an entry's word wants its prefix here
    expect(await html(q("catalogue.pays:aucun", "live"))).toContain("|IT| BELLA RADIO");
    const more = await call(`/admin/streams/rows?kind=vod&q=${encodeURIComponent("matrix")}&n=1`);
    expect(await more.text()).toContain("|FR| Matrix (VOST)");
    expect((await call("/admin/streams/rows?kind=vod&q=genr%3Ax&n=0")).status).toBe(204);
    // A stream a player measured: what was read, and what its name announced when it said otherwise.
    expect(await html(q("mesuré:oui"))).toContain("Aucun flux");
    try {
      expect(await recordMeasure(matrixId, 1920, 1080)).toEqual({ quality: "FHD", changed: true });
      const measured = await html(q("mesuré:oui"));
      expect(measured).toContain("1 flux pour");
      expect(measured).toContain("mesuré 1920 × 1080 · annoncé 4K");
      expect(await html(q("qualité:4k"))).not.toContain("|FR| Matrix (4K)");
      expect(await html(`/admin/content/${(await itemById(matrixId))!.contentId}`)).toContain(
        "qualité mesurée 1920 × 1080 (annoncée : 4K)",
      );
    } finally {
      await db
        .update(schema.xtreamStreams)
        .set({ measuredWidth: null, measuredHeight: null, measuredAt: null, announcedQuality: null, quality: "4K", qualityRank: 4 })
        .where(eq(schema.xtreamStreams.id, matrixId));
      await withCatalogLock(async () => {});
    }
  });

  it("serves htmx from its own assets and asks for confirmation through htmx, without inline script", async () => {
    const home = await html("/admin");
    expect(home).toContain('<script src="/admin/assets/htmx.min.js');
    expect(home).toContain('<meta name="htmx-config" content="{&quot;allowEval&quot;:false,&quot;includeIndicatorStyles&quot;:false}">');
    // The phone menu opens by swapping in the menu, rendered open; the current page stays highlighted.
    expect(home).toContain('hx-get="/admin/menu?path=%2Fadmin"');
    const menu = await html("/admin/menu?path=%2Fadmin%2Fepg");
    expect(menu).toMatch(/^<aside id="menu" class="sidebar" data-side="left" data-initial-mobile-open="true"/);
    expect(menu).toMatch(/href="\/admin\/epg"[^>]*aria-current="page"/);
    expect(await html("/admin/menu?path=https%3A%2F%2Fevil.test")).toMatch(/href="\/admin"[^>]*aria-current="page"/);
    // A form behind a confirmation posts through htmx, which answers by a redirect htmx follows.
    await setFavorite(PROFILE, "tmdb:movie:603", true);
    const key = encodeURIComponent("tmdb:movie:603");
    expect(await html("/admin/favorites")).toMatch(
      new RegExp(`hx-post="/admin/favorites/${PROFILE}/${key}/remove"[^>]*hx-confirm="Retirer ce favori \\?"`),
    );
    const r = await call(`/admin/favorites/${PROFILE}/${key}/remove`, {
      method: "POST",
      headers: { origin: "http://localhost", "HX-Request": "true" },
    });
    expect(r.status).toBe(204);
    expect(r.headers.get("hx-redirect")).toBe("/admin/favorites?ok=Favori+retir%C3%A9");
  });

  it("favourites: a key the app stored shows up, then goes away by POST", async () => {
    await setFavorite(PROFILE, "tmdb:movie:603", true);
    await setFavorite(PROFILE, "tmdb:movie:1", true); // points nowhere: shown as dead, never hidden
    const list = await html("/admin/favorites");
    expect(list).toContain("Matrix");
    expect(list).toContain("supprimé");
    expect(flash(await post(`/admin/favorites/${PROFILE}/${encodeURIComponent("tmdb:movie:603")}/remove`, {}))).toContain("Favori retiré");
    await post(`/admin/favorites/${PROFILE}/${encodeURIComponent("tmdb:movie:1")}/remove`, {});
    expect(await html("/admin/favorites")).toContain("Aucun favori");
    // A content's page puts it in « Ma liste », then takes it out.
    const sheet = (await call(`/admin/content/k/${encodeURIComponent("tmdb:movie:603")}`)).headers.get("location")!;
    expect(await html(sheet)).toContain("Ajouter à Ma liste");
    expect(flash(await post(`${sheet}/favorite`, { on: "1" }))).toBe(`${sheet}?ok=Ajouté à la liste de Hakim`);
    expect(await html(sheet)).toContain("Retirer de Ma liste");
    expect(await html("/admin/favorites")).toContain(`href="${sheet}"`);
    expect(flash(await post(`${sheet}/favorite`, {}))).toContain("Retiré de la liste de Hakim");
    expect(await html("/admin/favorites")).toContain("Aucun favori");
    expect((await post("/admin/content/999999/favorite", { on: "1" })).status).toBe(404);
  });

  it("history: a position moves from « En cours » to « Vus » and back to nothing", async () => {
    await setProgress(PROFILE, "tmdb:movie:603", 600, 7200);
    const ongoing = await html("/admin/history");
    expect(ongoing).toContain("Matrix");
    expect(ongoing).toContain("Marquer vu");
    expect(ongoing).toContain("8 %");
    expect(ongoing).toContain("Les plus regardés");
    // Played twice (a report 7 h after the last one): the most played card.
    await db.update(schema.appPlays).set({ lastAt: new Date(Date.now() - 7 * 3600_000) });
    await setProgress(PROFILE, "tmdb:movie:603", 700, 7200);
    expect(await html("/admin/history")).toMatch(/Les plus regardés[\s\S]*Matrix[\s\S]*<td class="text-end tabular-nums">2</);
    expect(flash(await post(`/admin/history/${PROFILE}/${encodeURIComponent("tmdb:movie:603")}/finished`, {}))).toContain("Marqué vu");
    const [p] = await listProgress();
    expect(p).toMatchObject({ contentKey: "tmdb:movie:603", position: 7200, duration: 7200, finished: true });
    expect(await html("/admin/history")).toContain("Marquer non vu");
    await post(`/admin/history/${PROFILE}/${encodeURIComponent("tmdb:movie:603")}/unfinished`, {});
    expect(await listProgress()).toEqual([]);
    await setProgress(PROFILE, "tmdb:movie:603", 600, 7200);
    await post(`/admin/history/${PROFILE}/${encodeURIComponent("tmdb:movie:603")}/delete`, {});
    expect(await listProgress()).toEqual([]);
    const dashboard = await html("/admin");
    expect(dashboard).toMatch(/>0<\/div><div[^>]*>favoris/);
  });

  it("caches: counts the seeded TMDB sheet", async () => {
    expect(await html("/admin/caches")).toMatch(/1 <span[^>]*>fiches/);
  });

  it("a variant's switch reloads its content's page, which follows at once", async () => {
    const contentOf = async () => {
      await withCatalogLock(async () => {}); // the background refresh queued before this one is done
      const it = await itemById(matrixId);
      const [c] = await db.select(titleContent).from(schema.catalogTitles).where(eq(schema.catalogTitles.id, it!.contentId!));
      return c;
    };
    expect(await contentOf()).toMatchObject({ visible: true, sourceCount: 2 });
    // The variant's visibility, on its content's page: the page reloads, the content follows without a `group` run.
    const categoriesHidden = async () =>
      (await db.select().from(schema.xtreamCategories))
        .map((c) => [`${c.kind}:${c.xtreamId}`, c.hidden] as const)
        .sort((x, y) => x[0].localeCompare(y[0]));
    const before = await categoriesHidden();
    const choose = (profile: string, choice: string) => post(`/admin/catalog/item/${matrixId}/visibility`, { profile, choice });
    const hide = await choose(String(PROFILE), "hidden");
    expect(hide.status).toBe(204);
    expect(hide.headers.get("hx-refresh")).toBe("true");
    expect((await itemById(matrixId))?.filtered).toBe(true);
    expect(await contentOf()).toMatchObject({ visible: true, sourceCount: 1 }); // the VOST stays
    expect(await categoriesHidden()).toEqual(before); // never a category with the same id
    const hiddenPage = await html(`/admin/content/${(await itemById(matrixId))!.contentId}`);
    expect(hiddenPage).toContain("masquée, à la main");
    expect(hiddenPage).toContain("À la main");
    await choose("all", "auto");
    expect((await itemById(matrixId))?.filtered).toBe(false);
    expect(await contentOf()).toMatchObject({ visible: true, sourceCount: 2 });
    expect((await choose("all", "partout")).status).toBe(400);
    expect((await choose("999", "hidden")).status).toBe(404);
    expect((await post("/admin/catalog/item/999999/visibility", { profile: "all", choice: "hidden" })).status).toBe(404);
    expect((await post("/admin/catalog/category/1/visible", {})).status).toBe(404); // no screen hides a category any more
  });

  it("a profile's filters: preview, save without applying, the banner to apply them, a refused query typed again, clear", async () => {
    const me = `/admin/profiles/${PROFILE}`;
    const preview = await (await post("/admin/profiles/preview", { query: "matrix", kind: "vod" })).text();
    expect(preview).toMatch(/Garde <span[^>]*>1<\/span> fiche sur 1 \(2 variantes sur 2\)/);
    expect(await (await post("/admin/profiles/preview", { query: "catalogue.genre:>5", kind: "vod" })).text()).toContain("pas un nombre");
    expect(flash(await post(`${me}/filters`, { kind: "live", query: 'xtream.marché:"fr"' }))).toContain("à appliquer");
    const page = await html(me);
    expect(page).toContain("Filtres modifiés depuis le dernier passage");
    expect(page).toContain(`action="${me}/apply"`);
    expect(page).toContain("xtream.marché:&quot;fr&quot;</textarea>");
    expect(page).toContain("tout est vu"); // the films and series have none
    expect(await html("/admin/profiles")).toContain("filtres à appliquer");
    // « Désactiver » keeps the query and says so; « Activer » puts it back.
    expect(page).toContain('name="enabled" value="0"');
    expect(flash(await post(`${me}/filters`, { kind: "live", query: 'xtream.marché:"fr"', enabled: "0" }))).toContain("Filtre désactivé");
    const off = await html(me);
    expect(off).toContain("désactivé · tout est vu");
    expect(off).toContain("xtream.marché:&quot;fr&quot;</textarea>");
    expect(off).toContain('name="enabled" value="1"');
    expect(await html("/admin/profiles")).toContain("tout (filtre désactivé)");
    expect(flash(await post(`${me}/filters`, { kind: "live", query: 'xtream.marché:"fr"', enabled: "1" }))).toContain("Filtre activé");
    expect(await html(me)).not.toContain("désactivé · tout est vu");
    const invalid = await (await post(`${me}/filters`, { kind: "vod", query: "catalogue.titre:/(/" })).text();
    expect(invalid).toContain("Requête invalide");
    expect(invalid).toContain("titre:/(/</textarea>");
    expect(flash(await post(`${me}/filters`, { kind: "live", query: "" }))).toContain("Filtre enregistré");
    expect((await db.select().from(schema.appProfileFilters)).map((f) => f.query)).toEqual([""]);
    // « Appliquer maintenant » judges this profile alone, in the background.
    expect(flash(await post(`${me}/apply`, {}))).toContain("lancé");
    await withCatalogLock(async () => {});
    expect(await html(me)).not.toContain("modifiés depuis le dernier passage");
  });

  it("profiles: created with a cropped picture, renamed, made default, deleted; the default one stays", async () => {
    const { default: sharp } = await import("sharp");
    const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#3366cc" } })
      .png()
      .toBuffer();
    const avatar = `data:image/png;base64,${png.toString("base64")}`;
    expect(await (await post("/admin/profiles", { name: "Sara", avatar: "" })).text()).toContain("La photo est obligatoire");
    expect(await (await post("/admin/profiles", { name: " ", avatar })).text()).toContain("Le nom est obligatoire");
    const created = await post("/admin/profiles", { name: " Sara ", avatar });
    expect(created.status).toBe(303);
    const to = created.headers.get("location")!;
    expect(to).toMatch(/^\/admin\/profiles\/\d+\?ok=/);
    const sara = Number(/\/profiles\/(\d+)/.exec(to)![1]);
    await withCatalogLock(async () => {}); // judged in the background
    const list = await html("/admin/profiles");
    expect(list).toContain("Sara");
    expect(list).toContain(`/img/avatars/${sara}.webp?v=`);
    expect(list).not.toContain("pas encore jugé");
    // The picture, a square WebP whatever was sent.
    const img = await server.request(`/img/avatars/${sara}.webp`);
    expect(img.headers.get("content-type")).toBe("image/webp");
    expect(await sharp(Buffer.from(await img.arrayBuffer())).metadata()).toMatchObject({ width: 256, height: 256, format: "webp" });
    expect(await (await post("/admin/profiles", { name: "sara", avatar })).text()).toContain("déjà"); // the name is unique, as cleaned
    expect(flash(await post(`/admin/profiles/${sara}`, { name: "Sarah", avatar: "" }))).toContain("Profil enregistré");
    // The playback settings: a switch left off is absent from the form.
    expect(flash(await post(`/admin/profiles/${sara}/settings`, { max_quality: "FHD", remember_variants: "on" }))).toContain(
      "Réglages de lecture",
    );
    expect(await profileById(sara)).toMatchObject({
      maxQuality: "FHD",
      autoPlayNext: false,
      rememberVariants: true,
      switchVariantOnFailure: false,
    });
    expect(await html(`/admin/profiles/${sara}`)).toContain('value="FHD" selected');
    expect(await html("/admin/profiles")).toContain("HD 1080p max · variantes mémorisées");
    expect((await post(`/admin/profiles/${sara}/settings`, { max_quality: "8K" })).headers.get("location")).toContain("err=");
    expect(await (await post(`/admin/profiles/${sara}`, { name: "Hakim", avatar: "" })).text()).toContain("déjà");
    expect(await (await post(`/admin/profiles/${sara}`, { name: "Sarah", avatar: "data:image/png;base64,bm9wZQ==" })).text()).toContain(
      "Photo illisible",
    );
    // The content page acts for the profile it shows.
    const sheet = await html(`/admin/content/${matrixId > 0 ? (await itemById(matrixId))!.contentId : 1}?profile=${sara}`);
    expect(sheet).toContain('aria-current="page"');
    expect(sheet).toContain(`name="profile" value="${sara}"`);
    // The default one cannot be deleted; the default moves.
    expect(flash(await post(`/admin/profiles/${PROFILE}/delete`, {}))).toContain("ne se supprime pas");
    expect(flash(await post(`/admin/profiles/${sara}/default`, {}))).toContain("Profil par défaut");
    expect(flash(await post(`/admin/profiles/${sara}/delete`, {}))).toContain("ne se supprime pas");
    expect(flash(await post(`/admin/profiles/${PROFILE}/default`, {}))).toContain("Profil par défaut");
    expect(flash(await post(`/admin/profiles/${sara}/delete`, {}))).toContain("Profil supprimé");
    expect((await call(`/admin/profiles/${sara}`)).status).toBe(404);
  });

  it("content page: split a variant and put it back, the page following the variant", async () => {
    const split = await post(`/admin/item/${matrixId}/split`, {});
    const alone = split.headers.get("hx-redirect")!;
    expect(alone).toMatch(/^\/admin\/content\/\d+\?v=\d+&ok=.+#variant-\d+$/);
    const page = await html(alone);
    expect(page).toContain("1 variante visible sur 1");
    expect(page).toContain("Revenir au groupement automatique");
    const reset = await post(`/admin/item/${matrixId}/reset`, {});
    expect(await html(reset.headers.get("hx-redirect")!)).toContain("2 variantes");
    expect((await call(`/admin/item/${matrixId}/merge-form`)).status).toBe(200);
  });

  it("waitlist: search TMDB, add a movie, remove it", async () => {
    expect(await html("/admin/waitlist")).toContain("Aucun film attendu");
    expect(await html("/admin/waitlist?q=mission")).toContain("Clé API TMDB non configurée");
    setSecretsForTests({ tmdb_api_key: "k" });
    vi.stubGlobal("fetch", async (u: URL) =>
      String(u).includes("/search/movie")
        ? Response.json({
            results: [
              { id: 603, title: "Matrix", release_date: "1999-03-31" },
              { id: 1200, title: "Mission : Impossible 9" },
            ],
          })
        : Response.json({ id: 1200, title: "Mission : Impossible 9", release_date: "2027-05-21" }),
    );
    try {
      const found = await html("/admin/waitlist?q=mission");
      expect(found).toContain("Au catalogue"); // Matrix
      expect(found).toContain('name="tmdb_id" value="1200"');
      expect(found).toContain(`name="profile" value="${PROFILE}"`);
      expect(flash(await post("/admin/waitlist", { tmdb_id: "1200", q: "mission", profile: String(PROFILE) }))).toContain(
        "Film ajouté à la liste d'attente",
      );
      expect(flash(await post("/admin/waitlist", { tmdb_id: "603", profile: String(PROFILE) }))).toContain(
        "déjà visible dans le catalogue",
      );
      expect(flash(await post("/admin/waitlist", { tmdb_id: "603", profile: "999" }))).toContain("Profil inconnu");
      const listed = await html("/admin/waitlist");
      expect(listed).toContain("Mission : Impossible 9");
      expect(listed).toContain("En attente");
      expect(listed).toContain("Sortie le 21 mai 2027");
      expect(listed).toContain("https://www.themoviedb.org/movie/1200");
      expect(listed).toContain("Hakim");
      expect(flash(await post(`/admin/waitlist/${PROFILE}/1200/remove`, {}))).toContain("Film retiré");
      expect(await html("/admin/waitlist")).toContain("Aucun film attendu");
    } finally {
      vi.unstubAllGlobals();
      setSecretsForTests({ tmdb_api_key: "" });
    }
  });

  it("answers an unexpected error as a page, or as a toast for an HTMX request, without its detail, which goes to the log", async () => {
    // Mounted again: a route added after `app` was built is not in it.
    admin.get("/__test/boom", () => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
    });
    const boom = new Hono().route("/admin", admin);
    const call = (path: string, init: RequestInit = {}) => boom.request(path, { ...init, headers: { cookie, ...(init.headers ?? {}) } });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const full = await call("/admin/__test/boom");
    expect(full.status).toBe(500);
    const body = await full.text();
    expect(body).toContain('role="alert"');
    expect(body).toContain('id="toaster"');
    expect(body).not.toContain("10.0.0.5");
    const ref = /réf\. ([0-9a-f]{6})/.exec(body)?.[1];
    expect(String(logged.mock.calls[0][0])).toContain(`${ref} GET /admin/__test/boom : `);
    expect(String(logged.mock.calls[0][0])).toContain("10.0.0.5:5432");
    const htmx = await call("/admin/__test/boom", { headers: { "HX-Request": "true" } });
    expect(htmx.status).toBe(200); // htmx swaps no 5xx: the toast goes to the toaster
    expect(htmx.headers.get("HX-Retarget")).toBe("#toaster");
    expect(htmx.headers.get("HX-Reswap")).toBe("beforeend");
    const toast = await htmx.text();
    expect(toast).toContain('class="toast"');
    expect(toast).not.toContain("10.0.0.5");
    logged.mockRestore();
  });

  it("a route identifier that is no positive integer is a 404, before any query", async () => {
    for (const p of [
      "/admin/content/abc",
      "/admin/content/0",
      "/admin/content/1.5",
      "/admin/content/99999999999",
      "/admin/item/-3/merge-form",
    ])
      expect((await call(p)).status, p).toBe(404);
  });

  it("an identifier out of range, a missing form id or a negative offset never reach the database", async () => {
    expect((await call("/admin/tasks/99999999999")).status).toBe(404);
    expect((await post("/admin/catalog/tmdb-assign", {})).status).toBe(404);
    expect((await post("/admin/catalog/tmdb-search", { id: "abc" })).status).toBe(404);
    expect((await post("/admin/item/merge-search", {})).status).toBe(404);
    const shelf = "/admin/catalog/shelf?kind=vod&shelf=genre%3Ascience-fiction";
    expect(await html(`${shelf}&n=-5`)).toBe(await html(`${shelf}&n=0`)); // numbered from 1, not from -4
    expect((await call("/admin/tasks?page=-3")).status).toBe(200);
    expect((await call("/admin/epg?page=-3")).status).toBe(200);
  });

  it("the EPG preview shows the day the page shows, not today", async () => {
    // Another day at noon: run a few minutes from midnight, neither programme reaches into the other's day.
    const later = new Date(Date.now() + 48 * 3600_000);
    later.setHours(12, 0, 0, 0);
    const minutes = Math.round((later.getTime() - Date.now()) / 60_000);
    await seedProgrammes([
      { channelId: "TF1.fr", start: -5, end: 5, title: "Maintenant unique" },
      { channelId: "TF1.fr", start: minutes, end: minutes + 10, title: "Demain unique" },
    ]);
    try {
      const tomorrow = new Date(later.getTime() + 5 * 60_000).toISOString();
      const page = await html(`/admin/epg?channel=TF1.fr&at=${encodeURIComponent(tomorrow)}`);
      expect(page).toContain("Demain unique");
      expect(page).not.toContain("Maintenant unique");
      const preview = await html(`/admin/epg/preview/TF1.fr?minutes=0&at=${encodeURIComponent(tomorrow)}`);
      expect(preview).toContain("Demain unique");
      expect(preview).not.toContain("Maintenant unique");
      // The panel hands the day it shows back to the next preview.
      expect(page).toMatch(/<input type="hidden" name="at" value="[^"]+"/);
      expect(await html("/admin/epg/preview/TF1.fr?minutes=0")).toContain("Maintenant unique"); // no day: now
    } finally {
      await db.delete(schema.cacheEpgProgrammes);
    }
  });

  it("fallback EPG sources: added on the EPG page, a page each, links chosen by hand, shown in the grid", async () => {
    const url = "https://epg.test/files/qatar1.xml";
    expect(flash(await post("/admin/epg/sources", { url }))).toContain("Source qatar1 ajoutée");
    expect(flash(await post("/admin/epg/sources", { url }))).toContain("déjà une source");
    expect(flash(await post("/admin/epg/sources", { url: "pas une adresse" }))).toContain("Adresse invalide");
    expect(await html("/admin/epg")).toContain("Sources EPG de secours");
    expect(await html("/admin/settings")).not.toContain("Sources EPG de secours");
    const [src] = await db.select().from(schema.settingsEpgSources);
    const base = `/admin/epg/sources/${src.id}`;
    await db.insert(schema.cacheEpgSourceChannels).values({ sourceId: src.id, channelId: "TF1.qa", names: ["TF1 Qatar"], programmes: 3 });
    const tf1 = await contentOfKey("live:fr-tf1");
    expect(tf1).toBeDefined();
    try {
      const page = await html(base);
      expect(page).toContain("Nos chaînes");
      expect(page).toContain('<option value="TF1.qa">');
      expect(await html(`${base}?tab=theirs`)).toContain("TF1 Qatar");
      const link = (fields: Record<string, string>) => post(`${base}/link`, { content_key: tf1.key, back: base, ...fields });
      expect(flash(await link({ action: "link", channel: "Autre.qa" }))).toContain("n'est pas une chaîne de cette source");
      expect(flash(await link({ action: "link", channel: "TF1.qa" }))).toContain("reliée à TF1.qa");
      // A redirect anywhere but this source's page falls back to it.
      expect(
        (await post(`${base}/link`, { content_key: tf1.key, action: "auto", back: "https://evil.test" })).headers.get("location"),
      ).toMatch(new RegExp(`^${base}\\?ok=`));
      await link({ action: "link", channel: "TF1.qa" });
      expect(await html(`${base}?show=linked`)).toContain("manuel");
      const guide = `@${src.id}/TF1.qa`;
      expect((await contentOfKey("live:fr-tf1")).epgFallbackId).toBe(guide);
      await seedProgrammes([{ channelId: guide, start: -5, end: 30, title: "Journal du Golfe" }]);
      const grid = await html("/admin/epg");
      expect(grid).toContain("Journal du Golfe");
      expect(grid).toContain("qatar1 · TF1.qa");
      // The grid's search is the filter language, on the channels' variants.
      expect(await html("/admin/epg?q=tf1")).toContain("Journal du Golfe");
      expect(await html(`/admin/epg?q=${encodeURIComponent('région:"fr"')}`)).toContain("Journal du Golfe");
      const neg = await html("/admin/epg?q=-tf1");
      expect(neg).not.toContain("Journal du Golfe");
      expect(await html(`/admin/epg?q=${encodeURIComponent("champ:x")}`)).toContain('role="alert"');
      expect(await html(`/admin/epg?channel=${encodeURIComponent(guide)}`)).toContain("source de secours");
      // The channel's page says how it finds its guide and lists what the base holds, under « Live » in the breadcrumb.
      const sheet = await html(`/admin/content/${tf1.id}`);
      expect(sheet).toContain("Rapprochement EPG");
      expect(sheet).toMatch(/Secours : <span[^>]*>qatar1<\/span>, chaîne <code[^>]*>TF1\.qa<\/code>,\s*rattachée à la main/);
      expect(sheet).toContain("Journal du Golfe");
      expect(sheet).toContain("en ce moment");
      expect(sheet).toMatch(/aria-label="Fil d'Ariane".*<a href="\/admin\/catalog\?kind=live"[^>]*>Live<\/a>.*aria-current="page">TF1</s);
      expect(await html(base)).toMatch(/aria-label="Fil d'Ariane".*<a href="\/admin\/epg"[^>]*>EPG<\/a>/s);
      expect(flash(await post(base, { name: "Qatar", url, offset: "-180" }))).toContain("Source enregistrée");
      expect((await db.select().from(schema.settingsEpgSources))[0]).toMatchObject({ name: "Qatar", enabled: false, offsetMinutes: -180 });
      expect(flash(await post(`${base}/delete`, {}))).toContain("Source supprimée");
      expect(await db.select().from(schema.settingsEpgSources)).toEqual([]);
      expect((await call(base)).status).toBe(404);
    } finally {
      await db.delete(schema.settingsEpgSources);
      await db.delete(schema.cacheEpgProgrammes);
    }
  });

  it("launching a task goes back to the task journal, whatever the Referer says", async () => {
    const r = await call("/admin/jobs/epg", {
      method: "POST",
      body: new URLSearchParams(),
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://localhost", referer: "::bad" },
    });
    expect(r.status).toBe(303);
    expect(new URL(r.headers.get("location")!, "http://x").pathname).toBe("/admin/tasks");
    await vi.waitUntil(async () => (await html("/admin/jobs/status")).includes("Aucun job en cours")); // the rebuild is over
  });

  it("a failed TMDB association says why in a sentence, never the query", async () => {
    setSecretsForTests({ tmdb_api_key: "k" });
    vi.stubGlobal("fetch", async () => Response.json({ id: 99999999999, title: "Trop grand", release_date: "2000-01-01" }));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await post("/admin/catalog/tmdb-assign", { id: String(matrixId), tmdb_id: "99999999999" });
      const text = await r.text();
      expect(text).not.toContain("Failed query");
      expect(text).not.toContain("select");
      expect(text).toContain("text-destructive");
      const unknown = await (await post("/admin/catalog/tmdb-assign", { id: "999999", tmdb_id: "603" })).text();
      expect(unknown).toContain("Variante introuvable");
    } finally {
      vi.unstubAllGlobals();
      logged.mockRestore();
      setSecretsForTests({ tmdb_api_key: "" });
    }
  });

  it("a filter on variants, applied from « Filtres »: the variant and the content say so", async () => {
    const page = await html(`/admin/profiles/${PROFILE}`);
    expect(page).toContain("Mots d&#39;un flux : xtream.");
    expect(page).toContain("catalogue.genre:&quot;animation&quot;"); // a filter writes every prefix
    expect(page).not.toContain('<code class="font-mono text-xs">visible</code>'); // searches only
    const save = (query: string) => post(`/admin/profiles/${PROFILE}/filters`, { kind: "vod", query });
    try {
      expect(flash(await save('xtream.langue:"vf"'))).toContain("Filtre enregistré");
      expect(await runAll("manual", "filters")).toBe(true);
      expect(await html(`/admin/profiles/${PROFILE}`)).not.toContain("modifiés depuis le dernier passage");
      // Matrix keeps its VF version, its VOST one is left out.
      const matrix = (await itemById(matrixId))!.contentId!;
      const sheet = await html(`/admin/content/${matrix}`);
      expect(sheet).toContain("Visible dans l&#39;app");
      expect(sheet).toContain("Hakim : écartée par son filtre");
      expect(sheet).toContain("Hakim : gardée par son filtre");
      expect(flash(await save('xtream.langue:"it"'))).toContain("Filtre enregistré");
      expect(await runAll("manual", "filters")).toBe(true);
      expect(await html(`/admin/content/${matrix}`)).toContain("Aucune variante servie : 2 variantes écartées par les filtres");
    } finally {
      await db.delete(schema.appProfileFilters);
      await runAll("manual", "group");
    }
  });

  it("the adult checkbox of the settings form: ticked serves adult contents, absent stops serving them", async () => {
    const form = {
      tmdb_language: "fr-FR",
      sync_cron: "0 3 * * *",
      epg_cron: "0 3 */3 * *",
      trending_cron: "30 4 * * *",
      markers_cron: "45 4 * * *",
      public_base_url: "",
    };
    expect((await post("/admin/settings", { ...form, serve_adult: "on" })).status).toBe(303);
    expect((await getSettings()).serve_adult).toBe("1");
    expect((await post("/admin/settings", form)).status).toBe(303);
    expect((await getSettings()).serve_adult).toBe("0");
  });

  it("launching the pipeline hands over the step to start from and the shrink acceptance", async () => {
    const spy = vi.mocked(launch);
    spy.mockClear();
    spy.mockImplementationOnce(() => true);
    const r = await post("/admin/jobs/pipeline", { from: "filters", accept_shrink: "1" });
    expect(flash(r)).toContain("à partir de « ");
    expect(spy).toHaveBeenCalledWith("pipeline", "filters", { acceptShrink: true });
    spy.mockImplementationOnce(() => true);
    await post("/admin/jobs/pipeline", { from: "nope" });
    expect(spy).toHaveBeenLastCalledWith("pipeline", undefined, { acceptShrink: false });
  });

  it("a content's page marks a movie seen, or every episode of a series, and undoes it", async () => {
    const sheetOf = async (key: string) => (await call(`/admin/content/k/${encodeURIComponent(key)}`)).headers.get("location")!;
    const movie = await sheetOf("tmdb:movie:603");
    expect(await html(movie)).not.toContain("Retirer de mes vus");
    expect(flash(await post(`${movie}/watched`, { on: "1" }))).toBe(`${movie}?ok=Marqué vu pour Hakim`);
    expect(await listProgress()).toMatchObject([{ contentKey: "tmdb:movie:603", finished: true }]);
    const seen = await html(movie);
    expect(seen).toContain("Retirer de mes vus");
    expect(seen).not.toContain("Marquer comme vu");
    expect(flash(await post(`${movie}/watched`, {}))).toContain("Retiré des vus de Hakim");
    expect(await listProgress()).toEqual([]);

    // A series: its episodes come from the provider's sheet (in cache here), all marked at once.
    await seedCategories([{ kind: "series", xtreamId: "30", name: "|FR| SERIES" }]);
    await seedTmdb("tv", 1396, { name: "Vincenzo", first_air_date: "2021-02-20" });
    await seedItems([
      { kind: "series", upstreamId: "200", name: "|FR| Vincenzo (MULTI)", cat: "30", tmdbId: 1396, matchStatus: "matched" },
    ]);
    await db.insert(schema.cacheXtreamInfo).values({
      accountId: ACCOUNT,
      kind: "series",
      xtreamId: "200",
      data: {
        seasons: [],
        info: {},
        episodes: {
          "1": [1, 2].map((n) => ({ id: `e1${n}`, episode_num: n, season: 1, title: `Vincenzo 1x0${n}`, container_extension: "mkv" })),
        },
      },
    });
    await runNaming();
    await groupAndFilter();
    const series = await sheetOf("tmdb:tv:1396");
    expect(await html(series)).toContain("Marquer comme vu");
    expect(flash(await post(`${series}/watched`, { on: "1" }))).toContain("Marqué vu pour Hakim");
    expect((await listProgress()).map((p) => [p.contentKey, p.finished]).sort()).toEqual([
      ["tmdb:tv:1396:s01e01", true],
      ["tmdb:tv:1396:s01e02", true],
    ]);
    const all = await html(series);
    expect(all).toContain("2 / 2 épisodes vus");
    expect(all).not.toContain("Marquer comme vu");
    await post(`${series}/watched`, {});
    expect(await listProgress()).toEqual([]);
    // One episode on its own: the page comes back on its line.
    const one = "tmdb:tv:1396:s01e02";
    expect(await html(series)).toContain(`name="episode" value="${one}"`);
    expect(flash(await post(`${series}/watched`, { episode: one, on: "1" }))).toBe(`${series}?ok=Épisode marqué vu pour Hakim#e1-2`);
    expect((await listProgress()).map((p) => [p.contentKey, p.finished])).toEqual([[one, true]]);
    expect(await html(series)).toContain("1 / 2 épisodes vus");
    expect(flash(await post(`${series}/watched`, { episode: one }))).toContain("Épisode retiré des vus de Hakim");
    expect(await listProgress()).toEqual([]);
    expect((await post(`${series}/watched`, { episode: "tmdb:movie:603", on: "1" })).status).toBe(404);
    const tf1 = await sheetOf("live:fr-tf1");
    expect(await html(tf1)).not.toContain("Marquer comme vu");
    expect((await post(`${tf1}/watched`, { on: "1" })).status).toBe(404);
  });

  it("Live: one tree the search and its shortcuts prune, the names left attached in place, a channel edited on its page", async () => {
    await seedItems([
      { kind: "live", upstreamId: "150", name: "|FR| ZED TV HD", cat: "20" },
      { kind: "live", upstreamId: "151", name: "|FR| ZED TV BIS", cat: "20" },
    ]);
    await runNaming();
    await db.insert(schema.cacheIptvorgChannels).values({ id: "TF1.fr", name: "TF1", country: "FR", categories: ["general"] });
    // What `channels` does with a name no known channel bears.
    await leaveUnknown(["|FR| ZED TV HD", "|FR| ZED TV BIS"]);
    // And with a list that is a country's: its channels are shown under it.
    await db.update(schema.catalogChannels).set({ country: "FR" }).where(eq(schema.catalogChannels.market, "fr"));
    await groupAndFilter();
    const variant = async (n: string) => (await db.select().from(vr).where(eq(vr.name, n)))[0];
    const live = "/admin/catalog?kind=live";

    // One screen: no menu entry, no page of its own for the channels. One tree, which the search prunes.
    const q = (text: string) => `${live}&${new URLSearchParams({ q: text })}`;
    const shown = await html(live);
    expect(shown).not.toContain('href="/admin/channels"');
    expect((await call("/admin/channels")).status).toBe(404);
    expect(shown).toContain('id="live-tree"');
    // Few channels: the tree comes unfolded, every channel under its country (a region, without one) and its theme.
    for (const name of ["France", "Région IT", "Généralistes", "Non reconnus", "TF1", "ZED TV BIS"]) expect(shown).toContain(name);
    // The shortcuts are searches written in advance: a click writes one in the box.
    const shortcuts = {
      "Dans l&#39;app de Hakim": 'profil:"Hakim"',
      "Toutes les chaînes": '-thème:"événements","non reconnus"',
      "Non rattachées": 'thème:"non reconnus" && (pays:fr || région:"it")', // what the profiles watch: a country, a region
      Événements: 'thème:"événements" && (pays:fr || région:"it")',
    };
    for (const [label, text] of Object.entries(shortcuts)) {
      expect(shown).toContain(label);
      expect(shown).toContain(`href="${q(text).replace(/&/g, "&amp;")}"`);
    }
    const all = await html(q(shortcuts["Toutes les chaînes"]));
    expect(all).toContain("TF1");
    expect(all).not.toContain("ZED TV"); // not a channel yet
    expect(all).toMatch(/data-variant="primary"[^>]*aria-current="page"[^>]*>Toutes les chaînes/s); // the search the box holds
    expect(await html(q(shortcuts["Événements"]))).toContain("Aucune chaîne");
    expect(await html(q("thème:>3"))).toContain("thème n&#39;est pas un nombre");
    const names = q(shortcuts["Non rattachées"]);
    const list = await html(names);
    expect(list).toContain("ZED TV BIS");
    expect(list).not.toContain("TF1");
    expect(list).toMatch(/hx-target="#name-\d+"/);
    // A branch loads its channels page by page, and a form of its lines comes back to it open.
    const branch = await html(`/admin/catalog/branch?${new URLSearchParams({ q: "", place: "FR", theme: "Non reconnus", n: "0" })}`);
    expect(branch).toContain("ZED TV BIS");
    expect(branch).toContain(String(new URLSearchParams({ back: `${live}&open=FR%7CNon+reconnus` })));
    expect((await call("/admin/catalog/branch?q=genr%3Ax&place=FR&theme=Sport")).status).toBe(204);
    expect(await html(`${live}&open=FR%7CNon+reconnus`)).toContain("ZED TV BIS");

    // « Autre… » unfolds a panel under the line: a search in the whole reference, a new channel.
    const panel = (q = "") =>
      `/admin/channels/panel?market=fr&title=${encodeURIComponent("ZED TV")}&slot=name-0&back=${encodeURIComponent(names)}${q}`;
    const unfolded = await html(panel());
    expect(unfolded).toContain("Ou une nouvelle chaîne, sous ce nom");
    expect(unfolded).toContain("|FR| ZED TV HD");
    expect(await html(panel("&q=zzz"))).toContain("Aucune chaîne ne s&#39;appelle « zzz »");
    expect((await call(panel().replace("slot=name-0", "slot=%22x"))).status).toBe(404);
    expect(await (await call("/admin/channels/panel/close")).text()).toBe("");

    const created = { name: "Zed", market: "fr", theme: "Cinéma", aliases: "ZED TV", back: names };
    // `flash` reads the redirect decoded: the screen as it was, its search included.
    const namesRead = decodeURIComponent(names.replace(/\+/g, " "));
    expect(flash(await post("/admin/channels", created))).toBe(`${namesRead}&ok=Zed enregistrée`);
    const [zed] = await db.select().from(schema.catalogChannels).where(isOurs);
    expect(await variant("|FR| ZED TV HD")).toMatchObject({
      channelName: "Zed",
      channelId: zed.id,
      theme: "Cinéma",
      contentKey: "live:fr-zed",
    });
    expect(flash(await post("/admin/channels", created))).toContain("err=« Zed » existe déjà dans ce marché");
    expect(flash(await post("/admin/channels/attach", { market: "fr", title: "ZED TV BIS", ref: `own:${zed.id}`, back: names }))).toBe(
      `${namesRead}&ok=« ZED TV BIS » rattaché à Zed`,
    );
    expect((await variant("|FR| ZED TV BIS")).contentKey).toBe("live:fr-zed");
    // A form never leads out of the screen.
    expect(flash(await post("/admin/channels/attach", { market: "fr", title: "X", ref: "nope", back: "https://elsewhere.test/" }))).toMatch(
      /^\/admin\/catalog\?kind=live&err=/,
    );

    // The channel's page carries what we say of it; renamed, it is another content and the page follows.
    const hd = await variant("|FR| ZED TV HD");
    const sheet = await html(`/admin/content/${hd.contentId}`);
    expect(sheet).toContain(`action="/admin/channels/${zed.id}"`);
    expect(sheet).toContain("ZED TV\nZED TV BIS");
    const fields = { name: "Zed TV", market: "fr", theme: "", aliases: "ZED TV\nZED TV BIS", iptv_id: "", item: String(hd.id) };
    const moved = flash(await post(`/admin/channels/${zed.id}`, fields));
    const renamed = await variant("|FR| ZED TV HD");
    expect(renamed).toMatchObject({ channelName: "Zed TV", contentKey: "live:fr-zed-tv" });
    expect(moved).toBe(`/admin/content/${renamed.contentId}?v=${hd.id}&ok=Chaîne enregistrée#variant-${hd.id}`);
    expect(flash(await post(`/admin/channels/${zed.id}`, { ...fields, market: "!" }))).toContain("err=Le marché est un code court");

    // A channel iptv-org knows has no row of ours until we say something of it: its form creates one.
    const tf1 = await variant("|FR| TF1 HD");
    const known = await html(`/admin/content/${tf1.contentId}`);
    expect(known).toContain('action="/admin/channels"');
    expect(known).toContain("iptv-org la connaît sous TF1.fr");
    expect(known).toContain("Dépliez pour préciser");

    expect(flash(await post(`/admin/channels/${zed.id}/delete`, { item: String(hd.id) }))).toContain("ok=Précisions retirées");
    const back = await variant("|FR| ZED TV HD");
    expect(back).toMatchObject({ channelName: null, theme: "Non reconnus" });
    // Not a channel any more: its page offers to attach its name.
    expect(await html(`/admin/content/${back.contentId}`)).toContain('hx-trigger="load"');
    expect((await post(`/admin/channels/${zed.id}/delete`, {})).status).toBe(404);
  });

  it("ends every session, this one included; a new login opens one again", async () => {
    expect((await call("/admin")).status).toBe(200);
    const r = await post("/admin/settings/revoke-sessions", {});
    expect(r.headers.get("hx-redirect") ?? r.headers.get("location")).toBe("/admin/login");
    expect((await call("/admin")).headers.get("location")).toBe("/admin/login"); // the cookie still sent is refused
    const ok = await post("/admin/login", { email: "admin@kanstrimi.test", password: "test" });
    cookie = ok.headers.get("set-cookie")!.split(";")[0];
    expect((await call("/admin")).status).toBe(200);
  });

  it("logs out", async () => {
    const r = await post("/admin/logout", {});
    expect(r.headers.get("hx-redirect")).toBe("/admin/login");
  });
});
