import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { eq, like, lt } from "drizzle-orm";
import { db, schema } from "@/db";
import { signedImagePath } from "@/shared";
import { player as api } from "..";
import { nightEnd } from "../epg";
import { remaining } from "../cards";
import { encodeCursor } from "../lists";
import { channelGroupName, liveChip } from "../channels";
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
  hideForAll,
  contentOfKey,
} from "@/test/db";

import {
  addStudio,
  applyFilters,
  createProfile,
  deleteProfile,
  listStudios,
  moveStudio,
  parseStudioRef,
  removeStudio,
  runNaming,
  saveFilter,
  studioDetail,
  studioSuggestions,
} from "@/catalog";
import { app } from "@/app";
import { resetPairingState } from "@/devices";
import { setSettings } from "@/config";

const daysAgo = (d: number) => new Date(Date.now() - d * 86400000);
const monthsAgo = (m: number) => {
  const d = new Date();
  d.setMonth(d.getMonth() - m);
  return d;
};
const ymd = (d: Date) => d.toISOString().split("T")[0];
/** Fallback titles carry the current year: undated by TMDB, they are released on its January 1st. */
const THIS_YEAR = new Date().getFullYear();

let token = "";
let code = "";
const call = (path: string, init: RequestInit = {}, auth = true) =>
  api.request(path, {
    ...init,
    headers: {
      host: "kanstrimi.test",
      ...(auth ? { authorization: `Bearer ${token}` } : {}),
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
// biome-ignore lint/suspicious/noExplicitAny: answers are read field by field, as the app would
const bodyOf = async (r: Response): Promise<any> => r.json();
// biome-ignore lint/suspicious/noExplicitAny: answers are read field by field, as the app would
const get = async (path: string, auth = true): Promise<{ status: number; body: any }> => {
  const r = await call(path, {}, auth);
  return { status: r.status, body: r.status === 204 ? null : await r.json() };
};

beforeAll(async () => {
  await resetDb();
  resetPairingState();
  await setSettings({
    last_sync_at: "2026-09-26T02:10:00.000Z",
  });
  await seedCategories([
    { kind: "vod", xtreamId: "10", name: "|FR| FILMS 4K DV" },
    { kind: "vod", xtreamId: "11", name: "|FR| FILMS VOST" },
    { kind: "vod", xtreamId: "12", name: "|FR| THRILLER" },
    { kind: "vod", xtreamId: "13", name: "|FR| ADULTES XXX" },
    { kind: "series", xtreamId: "30", name: "|FR| SERIES" },
    { kind: "live", xtreamId: "20", name: "FRANCE FHD | TV" },
    { kind: "live", xtreamId: "21", name: "SPORTS HD | TV" },
    { kind: "live", xtreamId: "22", name: "HIDDEN | TV", hidden: true },
  ]);
  const items = await seedItems([
    {
      kind: "vod",
      upstreamId: "1",
      name: "|FR| Matrix (4K)",
      cat: "10",
      tmdbId: 603,
      matchStatus: "matched",
      addedAt: daysAgo(9),
    },
    {
      kind: "vod",
      upstreamId: "2",
      name: "|FR| Matrix (VOST)",
      cat: "11",
      tmdbId: 603,
      matchStatus: "matched",
      addedAt: daysAgo(28),
    },
    {
      kind: "vod",
      upstreamId: "3",
      name: "|FR| Heat (VOST)",
      cat: "11",
      tmdbId: 949,
      matchStatus: "matched",
      addedAt: daysAgo(19),
    },
    {
      kind: "vod",
      upstreamId: "7",
      name: "|FR| Heat (Director's Cut) (VOST)",
      cat: "11",
      tmdbId: 949,
      matchStatus: "matched",
      addedAt: daysAgo(40),
    },
    {
      kind: "vod",
      upstreamId: "4",
      name: `AZ - Silver.Book.of.Dreams.${THIS_YEAR}`,
      cat: "12",
      matchStatus: "unmatched",
      addedAt: daysAgo(14),
    },
    { kind: "vod", upstreamId: "5", name: "|FR| Caché", cat: "12", matchStatus: "unmatched", hidden: true },
    {
      kind: "vod",
      upstreamId: "6",
      name: "|FR| Clan of Violence",
      cat: "13",
      matchStatus: "unmatched",
      addedAt: daysAgo(4),
    },
    {
      kind: "series",
      upstreamId: "200",
      name: "|FR| Vincenzo (MULTI)",
      cat: "30",
      tmdbId: 1396,
      matchStatus: "matched",
      addedAt: daysAgo(11),
    },
    { kind: "series", upstreamId: "201", name: "|FR| Vincenzo (VOST)", cat: "30", tmdbId: 1396, matchStatus: "matched" },
    {
      kind: "live",
      upstreamId: "100",
      name: "|FR| TF1 HD",
      cat: "20",
      section: "|FR| FRANCE FHD |FR|",
      raw: { num: 1, stream_icon: "http://x/tf1.png", epg_channel_id: "TF1.fr" },
    },
    {
      kind: "live",
      upstreamId: "101",
      name: "|FR| TF1 FHD",
      cat: "20",
      section: "|FR| FRANCE FHD |FR|",
      raw: { num: 2, stream_icon: "http://x/tf1-fhd.png", epg_channel_id: "TF1.fr" },
    },
    { kind: "live", upstreamId: "102", name: "|FR| BEIN SPORTS 1 HD", cat: "21", raw: { num: 30 } },
    { kind: "live", upstreamId: "103", name: "|FR| SECRET TV", cat: "22", raw: { num: 99 } },
  ]);
  await seedProgrammes([
    { channelId: "TF1.fr", start: -30, end: 30, title: "Journal", overview: "Les titres" },
    { channelId: "TF1.fr", start: 30, end: 120, title: "Film du soir" },
    { channelId: "TF1.fr", start: -180, end: -30, title: "Avant" },
    // More than a day ahead: always past the next 6:00.
    { channelId: "TF1.fr", start: 1500, end: 1560, title: "Après-demain" },
  ]);
  await seedTmdb("movie", 603, {
    title: "Matrix",
    original_title: "The Matrix",
    release_date: ymd(monthsAgo(11)),
    overview: "Thomas Anderson…",
    poster_path: "/abc.jpg",
    backdrop_path: "/bd.jpg",
    images: {
      logos: [
        { file_path: "/logo-en.png", iso_639_1: "en", vote_average: 9 },
        { file_path: "/logo-fr.svg", iso_639_1: "fr", vote_average: 8 },
        { file_path: "/logo-fr.png", iso_639_1: "fr", vote_average: 5 },
      ],
    },
    vote_average: 8.2,
    vote_count: 25000,
    genres: [
      { id: 28, name: "Action" },
      { id: 878, name: "Science-Fiction" },
    ],
    runtime: 136,
    credits: {
      cast: [{ id: 6384, name: "Keanu Reeves", character: "Neo", profile_path: "/keanu.jpg" }],
      crew: [{ name: "Lana Wachowski", job: "Director" }],
    },
    videos: { results: [{ key: "vKQi3bBA1y8", site: "YouTube", type: "Trailer", official: true }] },
    release_dates: { results: [{ iso_3166_1: "FR", release_dates: [{ certification: "12" }] }] },
  });
  await seedTmdb("movie", 949, {
    title: "Heat",
    original_title: "Heat",
    release_date: ymd(monthsAgo(1)),
    poster_path: "/heat.jpg",
    backdrop_path: "/heatb.jpg",
    vote_average: 7.9,
    vote_count: 7000,
    genres: [
      { id: 28, name: "Action" },
      { id: 80, name: "Crime" },
    ],
    runtime: 170,
    credits: {
      cast: [
        { id: 1158, name: "Al Pacino", character: "Vincent Hanna", profile_path: null },
        { id: 6384, name: "Keanu Reeves", character: "Un policier", profile_path: "/keanu.jpg" },
      ],
      crew: [],
    },
  });
  await seedTmdb("tv", 1396, {
    name: "Vincenzo",
    original_name: "빈센조",
    first_air_date: "2021-02-20",
    last_air_date: "2021-05-02",
    status: "Ended",
    episode_run_time: [80],
    poster_path: "/v.jpg",
    backdrop_path: "/vb.jpg",
    genres: [{ id: 80, name: "Crime" }],
    credits: { cast: [{ id: 6384, name: "Keanu Reeves", character: "Invité", profile_path: "/keanu.jpg" }], crew: [] },
    created_by: [{ name: "Park Jae-bum" }],
    vote_average: 8.4,
    vote_count: 900,
    seasons: [
      { season_number: 1, name: "Saison 1", air_date: "2021-02-20" },
      { season_number: 2, name: "Saison 2", air_date: "2025-03-01" },
    ],
  });
  // TMDB season 1 in cache: episode names come from there.
  await db.insert(schema.cacheTmdb).values({
    mediaType: "tv_season",
    tmdbId: 1396,
    lang: "fr-FR#s1",
    data: {
      episodes: [
        {
          episode_number: 1,
          name: "Épisode 1",
          overview: "Vincenzo arrive.",
          still_path: "/s1e1.jpg",
          runtime: 80,
          air_date: "2021-02-20",
        },
        { episode_number: 2, name: "Épisode 2", still_path: "/s1e2.jpg", runtime: 78, air_date: "2021-02-21" },
      ],
    },
  });
  // Provider get_series_info per variant, cached: MULTI has S1 (2 ep) and S2 (1 ep); VOST has S1 only.
  const providerInfo = (ids: Record<string, string[]>, names: Record<string, string>) => ({
    seasons: [],
    info: {},
    episodes: Object.fromEntries(
      Object.entries(ids).map(([season, list]) => [
        season,
        list.map((id, i) => ({
          id,
          episode_num: i + 1,
          season: Number(season),
          title: `|FR| Vincenzo ${season}x0${i + 1} - ${names[`${season}:${i + 1}`] ?? "?"} (MULTI)`,
          container_extension: "mkv",
          info: { duration_secs: 4800, plot: "Intrigue." },
        })),
      ]),
    ),
  });
  const multi = items.find((i) => i.upstreamId === "200")!,
    vost = items.find((i) => i.upstreamId === "201")!;
  await db.insert(schema.cacheXtreamInfo).values([
    {
      accountId: ACCOUNT,
      kind: "series",
      xtreamId: multi.upstreamId,
      data: providerInfo({ "1": ["e11", "e12"], "2": ["e21"] }, { "2:1": "Marée haute" }),
    },
    { accountId: ACCOUNT, kind: "series", xtreamId: vost.upstreamId, data: providerInfo({ "1": ["e11v", "e12v"] }, {}) },
  ]);
  await runNaming();
  await groupAndFilter();
});
afterAll(closeDb);

/** An image URL as the server writes it: signed, so that it may make the server download the image. */
const img = (size: string, tmdbPath: string) => `http://kanstrimi.test${signedImagePath(size, tmdbPath)}`;

describe("pairing", () => {
  it("POST /devices → code and token, GET /devices/{code} → pending then approved", async () => {
    const r = await call("/devices", { method: "POST" }, false);
    expect(r.status).toBe(201);
    const body = (await r.json()) as { code: string; url: string; expires_at: string; token: string };
    expect(body.code).toMatch(/^[A-Z2-9]{6}$/);
    expect(body.token).toMatch(/^dvc_/);
    expect(body.url).toBe(`http://kanstrimi.test/admin/pair/${body.code}`);
    expect(Date.parse(body.expires_at)).toBeGreaterThan(Date.now());
    code = body.code;
    token = body.token;
    expect((await get(`/devices/${code}`, false)).body).toEqual({ status: "pending" });
    expect((await get("/info")).status).toBe(401); // not approved yet
    expect((await get("/devices/nope", false)).status).toBe(400);
    expect((await get("/devices/ZZZZZZ", false)).body).toEqual({ status: "expired" });
    const { approvePairing } = await import("@/devices");
    await approvePairing(code, "Salon");
    expect((await get(`/devices/${code}`, false)).body).toEqual({ status: "approved", device_name: "Salon" });
    expect((await get("/info")).status).toBe(200);
  });

  it("401 without or with a bad token, on every authenticated route", async () => {
    for (const p of [
      "/info",
      "/home",
      "/movies",
      "/series",
      "/channels",
      "/search?q=a",
      "/playback/tmdb:movie:603",
      "/people/person:6384",
    ]) {
      expect((await get(p, false)).status, p).toBe(401);
      const r = await api.request(p, { headers: { authorization: "Bearer dvc_wrong" } });
      expect(r.status, p).toBe(401);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe("unauthorized");
    }
  });
});

describe("adult contents", () => {
  it("are hidden everywhere by default and served once the setting is on", async () => {
    const key = "fallback:movie:clan-of-violence:-";
    expect((await get("/movies")).body[0].movies.map((c: { id: string }) => c.id)).not.toContain(key);
    expect((await get(`/movies/${key}`)).status).toBe(404);
    expect((await get("/search?q=clan")).body.items).toEqual([]);
    expect((await call(`/favorites/${key}`, { method: "PUT" })).status).toBe(404);
    expect((await get("/info")).body.counts.movies).toBe(3);
    await setSettings({ serve_adult: "1" });
    expect((await get("/movies?limit=50")).body.items.map((c: { id: string }) => c.id)).toContain(key);
    expect((await get(`/movies/${key}`)).status).toBe(200);
    expect((await get("/search?q=clan")).body.items.map((c: { id: string }) => c.id)).toEqual([key]);
    expect((await get("/info")).body.counts.movies).toBe(4);
    await setSettings({ serve_adult: "0" });
  });

  it("an adult variant of a content that is not adult is never played without the setting", async () => {
    const flag = (xtreamId: string, nameAdult: boolean) =>
      db.update(schema.xtreamStreams).set({ adult: nameAdult }).where(eq(schema.xtreamStreams.upstreamId, xtreamId));
    await flag("7", true); // Heat, Director's Cut
    await flag("100", true); // TF1 HD
    const heatVariants = async () => (await get("/movies/tmdb:movie:949")).body.variants.map((v: { label: string }) => v.label);
    const tf1Variants = async () => (await get("/channels")).body[0].channels[0].variants.map((v: { label: string }) => v.label);
    expect(await heatVariants()).toEqual(["VOSTF · HD"]);
    expect((await get("/playback/tmdb:movie:949")).body.variants.length).toBe(1);
    expect(await tf1Variants()).toEqual(["FR · FHD"]);
    await setSettings({ serve_adult: "1" });
    expect(await heatVariants()).toEqual(["VOSTF · HD", "VOSTF · HD · Director's Cut"]);
    expect(await tf1Variants()).toEqual(["FR · FHD", "FR · HD"]);
    await setSettings({ serve_adult: "0" });
    await flag("7", false);
    await flag("100", false);
  });
});

describe("GET /info", () => {
  it("counts visible contents, tmdb rate and languages", async () => {
    const { status, body } = await get("/info");
    expect(status).toBe(200);
    expect(body.counts).toEqual({ movies: 3, series: 1, channels: 2 });
    expect(body.last_import).toBe("2026-09-26T02:10:00.000Z");
    expect(body.tmdb_rate).toBe(0.86);
    expect(body.catalog_languages).toEqual(["VF", "VOSTFR"]);
    expect(body.default_language_order).toBeUndefined();
    expect(typeof body.server_version).toBe("string");
  });
});

describe("profiles", () => {
  it("GET /profiles lists the household with avatars; /info says which one answers; X-Profile picks it", async () => {
    const { body } = await get("/profiles");
    expect(body.profiles).toEqual([
      {
        id: PROFILE,
        name: "Hakim",
        is_default: true,
        avatar: expect.stringMatching(/^http:\/\/kanstrimi\.test\/img\/avatars\/1\.webp\?v=[0-9a-f]{8}$/),
        settings: { max_quality: "4K", auto_play_next: true, remember_variants: true, switch_variant_on_failure: true },
      },
    ]);
    expect((await get("/info")).body.profile).toEqual(body.profiles[0]);
    const vost = await createProfile({ name: "VOST", avatar: null });
    expect(await saveFilter(vost.id, "vod", 'xtream.langue:"vostfr","vf"')).toBeNull();
    await applyFilters({ profileId: vost.id });
    // biome-ignore lint/suspicious/noExplicitAny: read field by field, as the app would
    const withHeader = async (path: string): Promise<any> => (await call(path, { headers: { "x-profile": String(vost.id) } })).json();
    expect((await withHeader("/info")).profile).toMatchObject({ id: vost.id, name: "VOST", is_default: false });
    // The filter's order: VOST first; its languages only.
    const sheet = await withHeader("/movies/tmdb:movie:603");
    expect(sheet.variants.map((v: { label: string }) => v.label)).toEqual(["VOSTF · HD", "FR · 4K DV"]);
    expect(sheet.languages).toEqual(["VOSTFR", "VF"]);
    expect((await get("/movies/tmdb:movie:603")).body.variants.map((v: { label: string }) => v.label)).toEqual([
      "FR · 4K DV",
      "VOSTF · HD",
    ]);
    // Its own list and progress.
    await call("/favorites/tmdb:movie:603", { method: "PUT", headers: { "x-profile": String(vost.id) } });
    expect((await withHeader("/movies/tmdb:movie:603")).is_favorite).toBe(true);
    expect((await get("/movies/tmdb:movie:603")).body.is_favorite).toBe(false);
    // An unknown or malformed profile.
    const gone = await call("/info", { headers: { "x-profile": "999" } });
    expect(gone.status).toBe(404);
    expect(((await gone.json()) as { error: { code: string } }).error.code).toBe("unknown_profile");
    expect((await call("/info", { headers: { "x-profile": "abc" } })).status).toBe(404);
    await deleteProfile(vost.id);
  });

  it("PUT /profiles/me/settings: each setting optional, the profile answered, a bad quality refused", async () => {
    const put = (body: unknown, profile?: number) =>
      call("/profiles/me/settings", {
        method: "PUT",
        body: JSON.stringify(body),
        headers: profile ? { "x-profile": String(profile) } : {},
      });
    let r = await put({ max_quality: "FHD", auto_play_next: false });
    expect(r.status).toBe(200);
    expect((await bodyOf(r)).settings).toEqual({
      max_quality: "FHD",
      auto_play_next: false,
      remember_variants: true,
      switch_variant_on_failure: true,
    });
    expect((await get("/info")).body.profile.settings.max_quality).toBe("FHD");
    r = await put({ switch_variant_on_failure: false });
    expect((await bodyOf(r)).settings).toMatchObject({ max_quality: "FHD", auto_play_next: false, switch_variant_on_failure: false });
    expect((await put({ max_quality: "8K" })).status).toBe(400);
    expect((await put({ auto_play_next: "oui" })).status).toBe(400);
    expect((await put({}, 999)).status).toBe(404);
    // Another profile keeps its own.
    const sara = await createProfile({ name: "Sara", avatar: null });
    expect((await bodyOf(await put({}, sara.id))).settings.max_quality).toBe("4K");
    await deleteProfile(sara.id);
    await put({ max_quality: "4K", auto_play_next: true, switch_variant_on_failure: true });
  });

  it("/img/avatars/{id}.webp: the picture, or an initial on a colour; 404 for a stranger", async () => {
    const r = await app.request("/img/avatars/1.webp?v=abc");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/webp");
    expect(r.headers.get("cache-control")).toContain("immutable");
    expect((await r.arrayBuffer()).byteLength).toBeGreaterThan(100);
    expect((await app.request("/img/avatars/999.webp")).status).toBe(404);
    expect((await app.request("/img/avatars/x.webp")).status).toBe(404);
  });
});

describe("GET /movies and /series", () => {
  it("rows: Nouveautés then genres with totals, twenty cards max", async () => {
    const { body } = await get("/movies");
    expect(body.map((r: { id: string; name: string; total: number }) => [r.id, r.name, r.total])).toEqual([
      ["recent", "Nouveautés", 3],
      ["action", "Action", 2],
      ["crime", "Crime", 1],
      ["science-fiction", "Science-Fiction", 1],
    ]);
    const recent = body[0].movies;
    // added_at of a content is the newest of its variants: Matrix comes first.
    expect(recent.map((c: { id: string }) => c.id)).toEqual([
      "tmdb:movie:603",
      `fallback:movie:silver-book-of-dreams:${THIS_YEAR}`,
      "tmdb:movie:949",
    ]);
    // A list item: every text written by the server.
    expect(recent[0]).toMatchObject({
      kind: "movie",
      title: "Matrix",
      poster: img("w500", "/abc.jpg"),
      facts: `${monthsAgo(11).getFullYear()} · ★ 8.2`,
      quality: "4K DV",
      badges: ["4K DV", "FR", "VOSTF"],
      hint: null,
      progress: null,
      watched: false,
      caption: null,
    });
    expect(recent[2].hint).toBe("VOSTF seul");
    expect(recent[1]).toMatchObject({ title: "Silver Book of Dreams", facts: String(THIS_YEAR), poster: null });
    const s = (await get("/series")).body;
    expect(s[0]).toMatchObject({ id: "recent", name: "Derniers épisodes", total: 1 });
    expect(s[0].series[0].id).toBe("tmdb:tv:20000".replace("20000", "1396"));
  });

  it("genres: kept in memory until the grouping rewrites the contents", async () => {
    const rowIds = async () => (await get("/movies")).body.map((r: { id: string }) => r.id);
    const heat = eq(schema.catalogTitles.key, "tmdb:movie:949"); // the only movie of « Crime »
    const [{ id: heatId }] = await db.select({ id: schema.catalogTitles.id }).from(schema.catalogTitles).where(heat);
    expect(await rowIds()).toContain("crime");
    const streams = await db
      .select({ id: schema.catalogStreams.xtreamId })
      .from(schema.catalogStreams)
      .where(eq(schema.catalogStreams.titleId, heatId));
    const shown = (hidden: boolean) =>
      hideForAll(
        streams.map((s) => s.id),
        hidden,
      );
    try {
      // Hidden behind the pipeline's back: the genre list is not read again.
      await db.update(schema.catalogTitles).set({ visible: false }).where(heat);
      expect(await rowIds()).toContain("crime");
      // Hidden for real: the grouping writes it, and the genres follow.
      await shown(true);
      await groupAndFilter();
      expect(await rowIds()).not.toContain("crime");
      expect((await get("/movies?genre=crime")).body.items).toEqual([]);
    } finally {
      await shown(false);
      await groupAndFilter();
    }
    expect(await rowIds()).toContain("crime");
    expect((await get("/movies?genre=crime")).body.items.map((c: { id: string }) => c.id)).toEqual(["tmdb:movie:949"]);
  });

  it("list: cursor pagination, sort and filters", async () => {
    const p1 = (await get("/movies?genre=recent&limit=2")).body;
    expect(p1.items.map((c: { id: string }) => c.id)).toEqual(["tmdb:movie:603", `fallback:movie:silver-book-of-dreams:${THIS_YEAR}`]);
    expect(p1.next_cursor).toBeTruthy();
    const p2 = (await get(`/movies?genre=recent&limit=2&cursor=${encodeURIComponent(p1.next_cursor)}`)).body;
    expect(p2.items.map((c: { id: string }) => c.id)).toEqual(["tmdb:movie:949"]);
    expect(p2.next_cursor).toBeNull();
    expect((await get("/movies?genre=action&sort=title")).body.items.map((c: { title: string }) => c.title)).toEqual(["Heat", "Matrix"]);
    expect((await get("/movies?genre=action&sort=rating")).body.items.map((c: { title: string }) => c.title)).toEqual(["Matrix", "Heat"]);
    expect((await get("/movies?genre=action&sort=year")).body.items.map((c: { facts: string }) => Number(c.facts.slice(0, 4)))).toEqual([
      monthsAgo(1).getFullYear(),
      monthsAgo(11).getFullYear(),
    ]);
    expect((await get("/movies?genre=recent&vf_available=1")).body.items.map((c: { id: string }) => c.id)).toEqual([
      "tmdb:movie:603",
      `fallback:movie:silver-book-of-dreams:${THIS_YEAR}`,
    ]);
    expect((await get("/movies?genre=recent&min_quality=4K")).body.items.map((c: { id: string }) => c.id)).toEqual(["tmdb:movie:603"]);
    expect((await get("/movies?genre=recent&dynamic_range=HDR")).body.items.map((c: { id: string }) => c.id)).toEqual(["tmdb:movie:603"]);
    expect((await get("/movies?genre=recent&language=vostfr")).body.items.map((c: { id: string }) => c.id)).toEqual([
      "tmdb:movie:603",
      "tmdb:movie:949",
    ]);
    expect((await get("/movies?genre=nope")).body).toEqual({ items: [], next_cursor: null });
    expect((await get("/movies?genre=recent&cursor=zzz")).status).toBe(400);
    // A cursor whose value has the wrong type for the sort is refused, not sent to Postgres.
    const cursorOf = (v: unknown) => encodeURIComponent(encodeCursor(v, 1));
    for (const path of [
      `/movies?sort=year&cursor=${cursorOf("abc")}`,
      `/movies?sort=rating&cursor=${cursorOf("abc")}`,
      `/movies?sort=title&cursor=${cursorOf(5)}`,
      `/movies?sort=release&cursor=${cursorOf(5)}`,
      `/movies?sort=recent&cursor=${cursorOf("not a date")}`,
      `/movies?sort=recent&cursor=${cursorOf(5)}`,
    ]) {
      const r = await get(path);
      expect([path, r.status, r.body.error?.code]).toEqual([path, 400, "bad_request"]);
    }
    expect((await get("/movies?genre=recent&min_quality=8K")).body).toEqual({
      error: { code: "bad_request", message: "min_quality doit valoir SD, HD, FHD ou 4K" },
    });
    expect((await get("/movies?genre=recent&min_quality=4k")).body.items.map((c: { id: string }) => c.id)).toEqual(["tmdb:movie:603"]);
    expect((await get("/movies?sort=nope")).body.error.message).toMatch(/^sort doit valoir release/);
    expect((await get("/movies?genre=recent&limit=abc")).body.error).toEqual({
      code: "bad_request",
      message: "limit doit être un entier positif",
    });
    expect((await get("/movies?genre=recent&limit=500")).status).toBe(200); // clamped, not refused
    expect((await get("/movies/sagas?limit=0")).body.error.code).toBe("bad_request");
    expect((await get("/search?scope=films")).body.error.message).toBe("scope doit valoir all, movies, series ou live");
  });
});

describe("GET /movies/{id}", () => {
  it("returns the full sheet with its variants and the provider's stream URLs", async () => {
    const { status, body } = await get("/movies/tmdb:movie:603");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      id: "tmdb:movie:603",
      kind: "movie",
      title: "Matrix",
      original_title: "The Matrix",
      year: monthsAgo(11).getFullYear(),
      end_year: null,
      overview: "Thomas Anderson…",
      runtime: 136,
      certification: "12",
      cast: [{ id: "person:6384", name: "Keanu Reeves", role: "Neo", photo: img("w185", "/keanu.jpg") }],
      director: "Lana Wachowski",
      trailer: "https://www.youtube.com/watch?v=vKQi3bBA1y8",
      backdrop: img("w1280", "/bd.jpg"),
      logo: img("w500", "/logo-fr.png"),
      has_tmdb: true,
      provider_category: null,
      raw_title: null,
      is_favorite: false,
      progress: null,
      max_quality: "4K",
      dynamic_range: "DV",
      languages: ["VF", "VOSTFR"],
    });
    expect(body.variants.map((v: { label: string }) => v.label)).toEqual(["FR · 4K DV", "VOSTF · HD"]);
    const src = body.variants[0];
    expect(src).toMatchObject({
      language: "VF",
      quality: "4K",
      dynamic_range: "DV",
      badge: "4K DV",
      container: "MKV",
      provider: { id: "xtream-1", name: "provider.test", kind: "xtream" },
      category: "|FR| FILMS 4K DV",
    });
    // The provider's own name of the stream: what tells two variants of the same quality apart.
    expect(typeof src.name).toBe("string");
    expect(src.id).toMatch(/^src-i[0-9a-z]+$/);
    expect(src.stream_url).toMatch(/^http:\/\/provider\.test\/movie\/u\/p\/\d+\.mkv$/);
  });

  it("an edition is a variant of its own, after the usual cut", async () => {
    const { body } = await get("/movies/tmdb:movie:949");
    expect(body.title).toBe("Heat");
    expect(body.variants.map((v: { label: string; edition?: string }) => [v.label, v.edition])).toEqual([
      ["VOSTF · HD", undefined],
      ["VOSTF · HD · Director's Cut", "Director's Cut"],
    ]);
  });

  it("fallback movie: has_tmdb false, provider category and raw title", async () => {
    const { body } = await get(`/movies/fallback:movie:silver-book-of-dreams:${THIS_YEAR}`);
    expect(body).toMatchObject({
      has_tmdb: false,
      provider_category: "|FR| THRILLER",
      raw_title: `AZ - Silver.Book.of.Dreams.${THIS_YEAR}`,
      title: "Silver Book of Dreams",
      year: THIS_YEAR,
      cast: [],
    });
  });

  it("404 for unknown, hidden or wrong-kind ids", async () => {
    for (const p of [
      "/movies/tmdb:movie:1",
      "/movies/fallback:movie:cache:-",
      "/movies/tmdb:tv:1396",
      "/movies/12345",
      "/series/tmdb:movie:603",
      "/series/tmdb:tv:1396:s01e01",
    ]) {
      const r = await get(p);
      expect(r.status, p).toBe(404);
      expect(r.body.error.code).toBe("not_found");
    }
  });
});

describe("GET /series/{id}", () => {
  it("merges episodes across variants, with TMDB names, variants per episode and the series' own, which play nothing", async () => {
    const { status, body } = await get("/series/tmdb:tv:1396");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      id: "tmdb:tv:1396",
      kind: "series",
      title: "Vincenzo",
      year: 2021,
      end_year: 2021,
      runtime: 80,
      director: "Park Jae-bum",
      languages: ["VF", "VOSTFR"],
      current_episode: { season: 1, number: 1, title: "Épisode 1" },
      hint: null,
    });
    expect(
      body.seasons.map((s: { number: number; title: string; year: number; episodes: unknown[] }) => [
        s.number,
        s.title,
        s.year,
        s.episodes.length,
      ]),
    ).toEqual([
      [1, "Saison 1", 2021, 2],
      [2, "Saison 2", 2025, 1],
    ]);
    const e1 = body.seasons[0].episodes[0];
    expect(e1).toMatchObject({
      id: "tmdb:tv:1396:s01e01",
      season: 1,
      number: 1,
      title: "Épisode 1",
      overview: "Vincenzo arrive.",
      runtime: 80,
      still: img("w300", "/s1e1.jpg"),
      air_date: "2021-02-20T00:00:00Z",
      progress: null,
      item: {
        facts: "1 h 20",
        badges: ["HD", "FR", "VOSTF"],
        hint: null,
        caption: "É1 · 1 h 20",
        overview: "Vincenzo arrive.",
      },
    });
    expect(e1.variants.map((v: { label: string }) => v.label)).toEqual(["FR · HD", "VOSTF · HD"]);
    expect(e1.variants[0].id).toMatch(/^src-e[0-9a-z]+$/);
    expect(e1.variants[0].stream_url).toMatch(/^http:\/\/provider\.test\/series\//);
    // S2E1 exists only in the MULTI variant: the provider title gives the name.
    const e21 = body.seasons[1].episodes[0];
    expect(e21).toMatchObject({ id: "tmdb:tv:1396:s02e01", title: "Marée haute", runtime: 80, overview: "Intrigue." });
    expect(e21.variants.map((v: { label: string }) => v.label)).toEqual(["FR · HD"]);
    // One language: its warning, which the app shows when the series plays in another one.
    expect(e21.item).toMatchObject({ badges: ["HD", "FR"], hint: "FR SEUL" });
    // The series' own variants: its streams, which play nothing.
    expect(body.variants.map((v: { label: string; stream_url: string | null }) => [v.label, v.stream_url])).toEqual([
      ["FR · HD", null],
      ["VOSTF · HD", null],
    ]);
    expect(body.variants[0].id).toMatch(/^src-i[0-9a-z]+$/);
    expect(body.hint).toBeNull();
  });
});

describe("channels", () => {
  it("GET /channels groups by market and theme (section of the category, else the category), one channel per content with its variants", async () => {
    const { body } = await get("/channels");
    expect(body.map((g: { id: string; name: string; channels: { id: string }[] }) => [g.id, g.name, g.channels.map((c) => c.id)])).toEqual([
      ["fr-generalistes", "France · Généralistes", ["live:fr-tf1"]],
      ["fr-sport", "France · Sport", ["live:fr-bein-sports-1"]],
    ]);
    expect(body[1]).toMatchObject({ section: "France", theme: "Sport" });
    const tf1 = body[0].channels[0];
    expect(tf1).toMatchObject({
      name: "TF1",
      number: 2,
      logo: "http://x/tf1-fhd.png",
      max_quality: "FHD",
      has_epg: true,
      is_favorite: false,
    });
    expect(tf1.variants.map((v: { label: string }) => v.label)).toEqual(["FR · FHD", "FR · HD"]);
    // One language: the chips name the quality only.
    expect(tf1.variants.map((v: { chip: string }) => v.chip)).toEqual(["FHD", "HD"]);
    expect(tf1.chips).toEqual(["FHD", "HD"]);
    expect(tf1.variants[0].container).toBe("TS");
    // The guide: TF1 is on air and has a following programme; beIN has no id in the guide at all.
    expect(tf1.now).toMatchObject({ title: "Journal", overview: "Les titres" });
    expect(tf1.next).toMatchObject({ title: "Film du soir" });
    expect(body[1].channels[0]).toMatchObject({ has_epg: false, now: null, next: null });
  });
  it("a channel sits under its country, a region's under the region, even when both bear the same code", async () => {
    expect(channelGroupName({ country: "QA", market: "fr", themes: ["Sport"] })).toBe("Qatar · Sport");
    expect(channelGroupName({ country: "IL", market: "is", themes: ["Infos"] })).toBe("Israël · Infos");
    expect(channelGroupName({ country: null, market: "ar", themes: ["Sport"] })).toBe("Monde arabe · Sport"); // pan-Arab
    const c = schema.catalogChannels;
    const [tf1, bein] = [eq(c.key, "live:fr-tf1"), eq(c.key, "live:fr-bein-sports-1")];
    const before = await db.select({ key: c.key, market: c.market, country: c.country }).from(c);
    try {
      // « ar » is the Arab world, AR Argentina.
      await db.update(c).set({ market: "arg", country: "AR" }).where(tf1);
      await db.update(c).set({ market: "ar", country: null }).where(bein);
      const { body } = await get("/channels");
      expect(body.map((g: { id: string; name: string }) => [g.id, g.name])).toEqual([
        ["pays-ar-generalistes", "Argentine · Généralistes"],
        ["ar-sport", "Monde arabe · Sport"],
      ]);
    } finally {
      for (const r of before) await db.update(c).set({ market: r.market, country: r.country }).where(eq(c.key, r.key));
    }
  });
  it("a channel mixing languages names them on its chips, VF as FR", () => {
    expect(liveChip({ quality: "HD", language: "VF" }, true)).toBe("HD/FR");
    expect(liveChip({ quality: "FHD", language: "EN" }, true)).toBe("FHD/EN");
    expect(liveChip({ quality: "FHD", language: "AR" }, false)).toBe("FHD");
  });
  it("GET /channels/{id} carries now/next too, in ISO UTC", async () => {
    const { status, body } = await get("/channels/live:fr-tf1");
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: "live:fr-tf1", has_epg: true });
    expect(body.now.title).toBe("Journal");
    expect(body.now.start).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(body.now.end)).toBeGreaterThan(Date.now());
    expect(Date.parse(body.next.start)).toBe(Date.parse(body.now.end));
    expect((await get("/channels/live:fr-secret-tv")).status).toBe(404);
    expect((await get("/channels/tmdb:movie:603")).status).toBe(404);
  });
  it("GET /channels/{id}/programmes: from the programme on air until 6:00, in order", async () => {
    // The broadcast day ends at 6:00: seeded and asked at a fixed afternoon, in the past of the other tests' guide.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2020, 0, 15, 14, 0) });
    try {
      await seedProgrammes([
        { channelId: "TF1.fr", start: -30, end: 30, title: "Journal", overview: "Les titres" },
        { channelId: "TF1.fr", start: 30, end: 120, title: "Film du soir" },
      ]);
      const { status, body } = await get("/channels/live:fr-tf1/programmes");
      expect(status).toBe(200);
      expect(body.map((p: { title: string }) => p.title)).toEqual(["Journal", "Film du soir"]);
      expect(body[0]).toMatchObject({ overview: "Les titres" });
      // A channel the guide does not know answers an empty day, an unknown one a 404.
      expect((await get("/channels/live:fr-bein-sports-1/programmes")).body).toEqual([]);
      expect((await get("/channels/live:fr-secret-tv/programmes")).status).toBe(404);
    } finally {
      vi.useRealTimers();
      await db.delete(schema.cacheEpgProgrammes).where(lt(schema.cacheEpgProgrammes.startAt, new Date(2021, 0, 1)));
    }
  });
  it("a channel the provider leaves without programmes shows its fallback source's guide", async () => {
    const bein = eq(schema.catalogChannels.key, "live:fr-bein-sports-1");
    await db.update(schema.catalogChannels).set({ epgFallbackId: "@9/beIN SPORTS 1.qa" }).where(bein);
    await seedProgrammes([{ channelId: "@9/beIN SPORTS 1.qa", start: -30, end: 60, title: "Ligue des champions" }]);
    try {
      const { body } = await get("/channels/live:fr-bein-sports-1");
      expect(body).toMatchObject({ has_epg: true, now: { title: "Ligue des champions" } });
      const groups = (await get("/channels")).body;
      expect(groups[1].channels[0]).toMatchObject({ has_epg: true, now: { title: "Ligue des champions" } });
      expect((await get("/channels/live:fr-bein-sports-1/programmes")).body.map((p: { title: string }) => p.title)).toEqual([
        "Ligue des champions",
      ]);
    } finally {
      await db.update(schema.catalogChannels).set({ epgFallbackId: null }).where(bein);
      await db.delete(schema.cacheEpgProgrammes).where(like(schema.cacheEpgProgrammes.channelId, "@9/%"));
    }
  });
  it("the broadcast day ends at the next 6:00", () => {
    const at = (h: number, m = 0) => new Date(2026, 8, 30, h, m);
    expect(nightEnd(at(23))).toEqual(new Date(2026, 9, 1, 6));
    expect(nightEnd(at(3))).toEqual(at(6));
    expect(nightEnd(at(6))).toEqual(new Date(2026, 9, 1, 6));
  });
});

describe("sheet texts and thresholds", () => {
  const put = (path: string, body: object) => call(path, { method: "PUT", body: JSON.stringify(body) });

  it("movie sheet: tagline, facts and rating written by the server", async () => {
    const { body } = await get("/movies/tmdb:movie:603");
    expect(body.tagline).toBe("FILM");
    expect(body.facts).toBe(`${monthsAgo(11).getFullYear()} · Action, Science-Fiction · 2 h 16`);
    expect(body.rating_label).toBe("★ 8.2");
    expect(body.play_label).toBe("Lecture");
  });

  it("series sheet: season count, years, first episode to play", async () => {
    const { body } = await get("/series/tmdb:tv:1396");
    expect(body.tagline).toBe("SÉRIE · 2 SAISONS");
    // Ended the year it began: one year, not « 2021 – 2021 ».
    expect(body.facts).toBe("2021 · Crime · 1 h 20");
    expect(body.rating_label).toBe("★ 8.4");
    expect(body.play_label).toBe("Lire S1 É1");
  });

  it("the sheet's play label is the home hero's: resume, watched, series episode", async () => {
    await put("/playback/tmdb:movie:603/progress", { position: 4520, duration: 8280 });
    const sheet = (await get("/movies/tmdb:movie:603")).body;
    const hero = (await get("/home")).body.heroes.find((h: { play_id: string }) => h.play_id === "tmdb:movie:603");
    expect(sheet.play_label).toBe("Reprendre · 1 h 03 restantes");
    expect(hero.play_label).toBe(sheet.play_label);
    await put("/playback/tmdb:movie:603/watched", { watched: true });
    expect((await get("/movies/tmdb:movie:603")).body.play_label).toBe("Revoir");
    await call("/playback/tmdb:movie:603/progress", { method: "DELETE" });
    await put("/playback/tmdb:tv:1396:s01e01/progress", { position: 4700, duration: 4800 });
    expect((await get("/series/tmdb:tv:1396")).body.play_label).toBe("Lire S1 É2");
    await put("/playback/tmdb:tv:1396:s01e02/progress", { position: 1140, duration: 4680 });
    expect((await get("/series/tmdb:tv:1396")).body.play_label).toBe("Reprendre S1 É2");
    await call("/playback/tmdb:tv:1396:s01e01/progress", { method: "DELETE" });
    await call("/playback/tmdb:tv:1396:s01e02/progress", { method: "DELETE" });
  });

  it("progress.resumable: false at 4 %, true at 6 %, false at 91 %", async () => {
    const resumable = async (position: number) => {
      await put("/playback/tmdb:movie:603/progress", { position, duration: 100 });
      return (await get("/movies/tmdb:movie:603")).body.progress.resumable;
    };
    expect(await resumable(4)).toBe(false);
    expect(await resumable(6)).toBe(true);
    expect(await resumable(91)).toBe(false);
    await call("/playback/tmdb:movie:603/progress", { method: "DELETE" });
  });
});

describe("playback and progress", () => {
  it("movie: variants, no resume, duration from runtime; then progress drives resume_at and the home row", async () => {
    let p = (await get("/playback/tmdb:movie:603")).body;
    expect(p).toMatchObject({ resume_at: null, duration: 136 * 60, next: null });
    expect(p.variants.length).toBe(2);
    // The player's « Distribution » panel: the sheet's cast.
    expect(p.cast).toEqual([{ id: "person:6384", name: "Keanu Reeves", role: "Neo", photo: img("w185", "/keanu.jpg") }]);
    let r = await call("/playback/tmdb:movie:603/progress", { method: "PUT", body: JSON.stringify({ position: 4520, duration: 8280 }) });
    expect(r.status).toBe(204);
    p = (await get("/playback/tmdb:movie:603")).body;
    expect(p).toMatchObject({ resume_at: 4520, duration: 8280 });
    expect((await get("/movies/tmdb:movie:603")).body.progress).toEqual({
      position: 4520,
      duration: 8280,
      finished: false,
      resumable: true,
    });
    r = await call("/playback/tmdb:movie:603/progress", { method: "PUT", body: JSON.stringify({ position: -1 }) });
    expect(r.status).toBe(400);
    expect(
      (await call("/playback/tmdb:movie:999/progress", { method: "PUT", body: JSON.stringify({ position: 1, duration: 2 }) })).status,
    ).toBe(404);
    expect(
      (await call("/playback/live:fr-tf1/progress", { method: "PUT", body: JSON.stringify({ position: 1, duration: 2 }) })).status,
    ).toBe(404);
  });

  it("episode: variants of that episode and the next one, season change included", async () => {
    const p = (await get("/playback/tmdb:tv:1396:s01e02")).body;
    expect(p.variants.map((v: { label: string }) => v.label)).toEqual(["FR · HD", "VOSTF · HD"]);
    expect(p.duration).toBe(78 * 60);
    // An episode shows the series' cast.
    expect(p.cast).toEqual([{ id: "person:6384", name: "Keanu Reeves", role: "Invité", photo: img("w185", "/keanu.jpg") }]);
    expect(p.next).toMatchObject({
      id: "tmdb:tv:1396:s02e01",
      title: "Marée haute",
      season: 2,
      number: 1,
      runtime: 80,
      languages: ["VF"],
      max_quality: "HD",
      // What « À suivre » draws, written here; the episode playing is named too.
      heading: "ÉPISODE SUIVANT",
      item: {
        id: "tmdb:tv:1396:s02e01",
        kind: "episode",
        title: "Marée haute",
        facts: "Vincenzo · S2 · É1 · 1 h 20",
        badges: ["HD", "FR"],
      },
    });
    expect(p.episode).toMatchObject({ id: "tmdb:tv:1396:s01e02", season: 1, number: 2 });
    expect((await get("/playback/tmdb:tv:1396:s02e01")).body.next).toBeNull();
    expect((await get("/playback/tmdb:tv:1396:s09e09")).status).toBe(404);
    // Before the last episode the next one follows; without TMDB, nothing related.
    expect((await get("/playback/tmdb:tv:1396:s01e02/suggestions")).body).toEqual({ related: [], next: null });
    expect((await get("/playback/tmdb:tv:1396/suggestions")).status).toBe(404);
    expect((await get("/series/tmdb:tv:1396")).body.related).toEqual([]);
    // A series id plays the episode it resumes on: the first one before anything was watched.
    expect((await get("/playback/tmdb:tv:1396")).body).toMatchObject({
      episode: { id: "tmdb:tv:1396:s01e01", season: 1, number: 1 },
      next: { id: "tmdb:tv:1396:s01e02" },
    });
    await call("/playback/tmdb:tv:1396:s01e01/progress", { method: "PUT", body: JSON.stringify({ position: 4700, duration: 4800 }) });
    await call("/playback/tmdb:tv:1396:s01e02/progress", { method: "PUT", body: JSON.stringify({ position: 1140, duration: 4680 }) });
    const sheet = (await get("/series/tmdb:tv:1396")).body;
    expect(sheet.current_episode).toEqual({ season: 1, number: 2, title: "Épisode 2" });
    expect(sheet.progress).toEqual({ position: 1140, duration: 4680, finished: false, resumable: true });
    expect(sheet.seasons[0].episodes[0].progress).toEqual({ position: 4700, duration: 4800, finished: true, resumable: false });
    expect(sheet.seasons[0].episodes.map((e: { item: { facts: string } }) => e.item.facts)).toEqual([
      "1 h 20 · Vu",
      "1 h 18 · 59 min restantes",
    ]);
    expect((await get("/playback/tmdb:tv:1396")).body).toMatchObject({
      episode: { id: "tmdb:tv:1396:s01e02", season: 1, number: 2, title: "Épisode 2" },
      resume_at: 1140,
    });
    // The series id answers exactly as the episode it resumes on does.
    expect((await get("/playback/tmdb:tv:1396")).body).toEqual((await get("/playback/tmdb:tv:1396:s01e02")).body);
  });

  it("channel: variants only", async () => {
    expect((await get("/playback/live:fr-tf1")).body).toMatchObject({ resume_at: null, duration: null, next: null });
  });
});

describe("GET /home", () => {
  it("hero, resume row (movie + episode), recent rows, favourites row", async () => {
    await call("/favorites/tmdb:movie:949", { method: "PUT" });
    const { body } = await get("/home");
    // Nothing awaited, no trend, no new episode: the lifeboat, the newest matched movies with poster and backdrop.
    expect(body.heroes.map((h: { tagline: string; play_id: string }) => [h.tagline, h.play_id])).toEqual([
      ["FILM · NOUVEAUTÉ", "tmdb:movie:603"],
      ["FILM · NOUVEAUTÉ", "tmdb:movie:949"],
    ]);
    expect(body.heroes[0]).toMatchObject({
      item: {
        id: "tmdb:movie:603",
        picture: img("w1280", "/bd.jpg"),
        badges: ["4K DV", "FR", "VOSTF"],
        facts: expect.stringMatching(/^\d{4} · Action · 2 h 16$/),
      },
      runtime: 136,
      certification: "12",
      is_favorite: false,
      // Matrix is in progress: Lecture resumes it, the slide says so.
      resume_at: 4520,
      play_label: "Reprendre · 1 h 03 restantes",
    });
    expect(body.heroes[1].play_label).toBe("Lecture");
    expect(body.heroes[0].item.progress).toBeGreaterThan(0);
    expect(body.heroes[0].variants.length).toBe(2);
    expect(body.heroes[0].episode).toBeUndefined();
    expect(body.rows.map((r: { id: string; kind: string }) => [r.id, r.kind])).toEqual([
      ["resume", "resume"],
      ["recent-movies", "recent_movies"],
      ["recent-series", "recent_series"],
      ["favorites", "favorites"],
    ]);
    // Nothing chosen for these titles yet.
    expect(body.heroes.map((h: { remembered: unknown }) => h.remembered)).toEqual([null, null]);
    const resume = body.rows[0].cards;
    expect(resume.map((c: { id: string }) => c.id)).toEqual(["tmdb:tv:1396:s01e02", "tmdb:movie:603"]);
    // Logos too: the card draws the title on its picture (null when TMDB has none).
    expect(resume[1]).toHaveProperty("logo");
    // The episode under its series' title and picture, its code and the time left written.
    expect(resume[0]).toMatchObject({
      kind: "episode",
      title: "Vincenzo",
      progress: 1140 / 4680,
      picture: img("w1280", "/vb.jpg"),
      caption: "S1 · É2 · 59 min restantes",
      watched: false,
    });
    expect(body.rows[1].cards.map((c: { id: string }) => c.id)).toEqual(["tmdb:movie:603", "tmdb:movie:949"]);
    expect(body.rows[3].cards.map((c: { id: string }) => c.id)).toEqual(["tmdb:movie:949"]);
    expect(Date.parse(body.generated_at)).toBeGreaterThan(0);
  });
});

describe("search and favourites", () => {
  it("GET /search: one list ranked by relevance, prefix, accent-insensitive, cast, scope", async () => {
    const ids = (r: { items: { id: string }[] }) => r.items.map((c) => c.id);
    let r = (await get("/search?q=matr")).body;
    expect(ids(r)).toEqual(["tmdb:movie:603"]);
    expect(r.items[0]).toMatchObject({ kind: "movie", facts: expect.stringMatching(/^\d{4} · ★ 8\.2$/), overview: null });
    // An equal title comes first, punctuation and case aside, the original title included.
    r = (await get("/search?q=THE-MATRIX")).body;
    expect(ids(r)[0]).toBe("tmdb:movie:603");
    r = (await get("/search?q=pacino")).body;
    expect(ids(r)).toEqual(["tmdb:movie:949"]);
    // A channel says which group of the Direct screen it sits in.
    r = (await get("/search?q=tf1&scope=live")).body;
    expect(r.items).toEqual([expect.objectContaining({ id: "live:fr-tf1", kind: "live", title: "TF1", facts: "France · Généralistes" })]);
    r = (await get("/search?q=vincenzo&scope=movies")).body;
    expect(r).toEqual({ query: "vincenzo", items: [] });
    expect((await get("/search?q=")).body.items).toEqual([]);
    // Nothing on the prefixes: the titles that look like the query, typos forgiven; a series says so.
    r = (await get("/search?q=vincenso")).body;
    expect(r.items[0]).toMatchObject({ id: "tmdb:tv:1396", facts: expect.stringMatching(/^Série · \d{4}/) });
    r = (await get("/search?q=matrixx")).body;
    expect(ids(r)).toEqual(["tmdb:movie:603"]);
    // Nonsense and too short a query find nothing.
    expect((await get("/search?q=xyzqw")).body.items).toEqual([]);
    expect((await get("/search?q=hx")).body.items).toEqual([]);
    expect((await get("/search?q=a&scope=x")).status).toBe(400);
  });
  it("PUT/DELETE /favorites/{id}: 204, reflected in sheets and channels", async () => {
    expect((await call("/favorites/live:fr-tf1", { method: "PUT" })).status).toBe(204);
    expect((await get("/channels/live:fr-tf1")).body.is_favorite).toBe(true);
    expect((await get("/movies/tmdb:movie:949")).body.is_favorite).toBe(true);
    expect((await call("/favorites/tmdb:movie:949", { method: "DELETE" })).status).toBe(204);
    expect((await get("/movies/tmdb:movie:949")).body.is_favorite).toBe(false);
    expect((await call("/favorites/tmdb:movie:1", { method: "PUT" })).status).toBe(404);
    expect((await call("/favorites/tmdb:tv:1396:s01e01", { method: "PUT" })).status).toBe(404);
  });
});

describe("Nouveautés, release order and visible variants", () => {
  // Seeded after the catalogue tests, whose rows and counts must not see these movies.
  beforeAll(async () => {
    await seedItems([
      { kind: "vod", upstreamId: "n1", name: "|FR| Alpha (VF)", cat: "12", tmdbId: 2001, matchStatus: "matched", addedAt: daysAgo(5) },
      {
        kind: "vod",
        upstreamId: "n1-hidden",
        name: "|FR| Alpha 4K (VOST)",
        cat: "12",
        tmdbId: 2001,
        matchStatus: "matched",
        addedAt: daysAgo(1),
        hidden: true,
      },
      { kind: "vod", upstreamId: "n2", name: "|FR| Beta (VF)", cat: "12", tmdbId: 2002, matchStatus: "matched", addedAt: daysAgo(6) },
      { kind: "vod", upstreamId: "n3", name: "|FR| Gamma (VF)", cat: "12", tmdbId: 2003, matchStatus: "matched", addedAt: daysAgo(1) },
      { kind: "vod", upstreamId: "n4", name: "|FR| Undated (VF)", cat: "12", matchStatus: "unmatched", addedAt: daysAgo(1) },
    ]);
    const films: [number, string, string][] = [
      [2001, "Alpha", ymd(daysAgo(20))],
      [2002, "Beta", ymd(daysAgo(20))],
      [2003, "Gamma", ymd(monthsAgo(16))],
    ];
    for (const [id, title, release_date] of films) {
      await seedTmdb("movie", id, {
        title,
        original_title: title,
        release_date,
        genres: [{ id: 28, name: "Action" }],
        credits: { cast: [], crew: [] },
      });
    }
    await runNaming();
    await groupAndFilter();
  });

  it("Nouveautés: released in the last twelve months, whatever the arrival", async () => {
    const ids = (await get("/movies?genre=recent&limit=50")).body.items.map((c: { id: string }) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["tmdb:movie:2001", "tmdb:movie:2002"]));
    expect(ids).not.toContain("tmdb:movie:2003"); // arrived yesterday, released 16 months ago
    expect(ids).not.toContain("fallback:movie:undated:-");
  });

  it("aggregates ignore hidden variants: quality, languages and arrival", async () => {
    const alpha = (await get("/movies?genre=recent&limit=50")).body.items.find((c: { id: string }) => c.id === "tmdb:movie:2001");
    expect(alpha.badges).not.toContain("4K");
    expect(alpha.badges.filter((b: string) => !/^(SD|HD|FHD|4K)\b/.test(b))).toEqual(["FR"]);
    const row = await contentOfKey("tmdb:movie:2001");
    expect(row.addedAt.getTime()).toBeLessThan(daysAgo(4).getTime());
  });

  it("sort=release: newest first, ties by id, undated last, stable across pages", async () => {
    const titles: string[] = [];
    let cursor = "";
    do {
      const page = (await get(`/movies?sort=release&limit=2${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).body;
      titles.push(...page.items.map((c: { title: string }) => c.title));
      cursor = page.next_cursor ?? "";
    } while (cursor);
    expect(new Set(titles).size).toBe(titles.length);
    expect(titles.length).toBe((await get("/info")).body.counts.movies);
    expect(titles.indexOf("Alpha")).toBe(titles.indexOf("Beta") + 1);
    expect(titles.indexOf("Gamma")).toBeGreaterThan(titles.indexOf("Alpha"));
    expect(titles.at(-1)).toBe("Undated");
  });
});

describe("sagas", () => {
  // Seeded after the catalogue tests, whose rows and counts must not see these movies.
  beforeAll(async () => {
    const movie = (upstreamId: string, name: string, tmdbId: number, hidden = false) =>
      ({ kind: "vod", upstreamId, name, cat: "12", tmdbId, matchStatus: "matched", addedAt: daysAgo(3), hidden }) as const;
    await seedItems([
      movie("s1", "|FR| Trilogie Un (VF)", 3001),
      movie("s2", "|FR| Trilogie Deux (VF)", 3002),
      movie("s3", "|FR| Trilogie Trois (VF)", 3003),
      movie("s4", "|FR| Duo Visible (VF)", 3004),
      movie("s5", "|FR| Duo Caché (VF)", 3005, true),
      movie("s6", "|FR| Ancien Un (VF)", 3006),
      movie("s7", "|FR| Ancien Deux (VF)", 3007),
    ]);
    const saga = (id: number, name: string) => ({ id, name, poster_path: `/saga${id}.jpg`, backdrop_path: `/sagab${id}.jpg` });
    const films: [number, string, Date, ReturnType<typeof saga>][] = [
      [3001, "Trilogie Un", monthsAgo(40), saga(900, "Trilogie - Saga")],
      [3002, "Trilogie Deux", monthsAgo(20), saga(900, "Trilogie - Saga")],
      [3003, "Trilogie Trois", daysAgo(10), saga(900, "Trilogie - Saga")],
      [3004, "Duo Visible", daysAgo(5), saga(901, "Duo - Saga")],
      [3005, "Duo Caché", daysAgo(5), saga(901, "Duo - Saga")],
      [3006, "Ancien Un", monthsAgo(60), saga(902, "Ancien - Saga")],
      [3007, "Ancien Deux", monthsAgo(30), saga(902, "Ancien - Saga")],
    ];
    for (const [id, title, released, belongs_to_collection] of films) {
      await seedTmdb("movie", id, {
        title,
        original_title: title,
        release_date: ymd(released),
        belongs_to_collection,
        credits: { cast: [], crew: [] },
      });
    }
    await runNaming();
    await groupAndFilter();
  });

  it("GET /movies/sagas: two visible movies or more, freshest first, by cursor", async () => {
    const items: { id: string }[] = [];
    let cursor = "";
    do {
      const page = (await get(`/movies/sagas?limit=1${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).body;
      items.push(...page.items);
      cursor = page.next_cursor ?? "";
    } while (cursor);
    expect(items).toEqual([
      {
        id: "saga:900",
        kind: "saga",
        title: "Trilogie - Saga",
        logo: null,
        poster: img("w500", "/saga900.jpg"),
        picture: img("w1280", "/sagab900.jpg"),
        facts: "3 films",
        quality: null,
        badges: [],
        hint: null,
        progress: null,
        watched: false,
        caption: null,
        overview: null,
      },
      expect.objectContaining({ id: "saga:902", facts: "2 films" }),
    ]);
    expect((await get("/movies/sagas?cursor=zzz")).status).toBe(400);
  });

  it("GET /movies/sagas/{id}: its visible movies, latest release first; 404 below two", async () => {
    const { status, body } = await get("/movies/sagas/saga:900");
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: "saga:900", name: "Trilogie - Saga", count: 3, heading: "SAGA", facts: "3 films" });
    expect(body.movies.map((c: { title: string }) => c.title)).toEqual(["Trilogie Trois", "Trilogie Deux", "Trilogie Un"]);
    expect((await get("/movies/sagas/saga:901")).status).toBe(404);
    expect((await get("/movies/sagas/nope")).status).toBe(404);
  });

  it("movie sheet: its saga when shown, nothing otherwise", async () => {
    expect((await get("/movies/tmdb:movie:3002")).body.saga).toEqual({
      id: "saga:900",
      name: "Trilogie - Saga",
      count: 3,
      label: "Trilogie - Saga · 3 films",
    });
    expect((await get("/movies/tmdb:movie:3004")).body.saga).toBeUndefined();
    expect((await get("/movies/tmdb:movie:603")).body.saga).toBeUndefined();
  });
});

describe("people", () => {
  beforeAll(async () => {
    await seedItems([
      {
        kind: "vod",
        upstreamId: "pe1",
        name: "|FR| Film Caché Keanu (VF)",
        cat: "12",
        tmdbId: 3101,
        matchStatus: "matched",
        hidden: true,
      },
    ]);
    await seedTmdb("movie", 3101, {
      title: "Film Caché Keanu",
      original_title: "Film Caché Keanu",
      release_date: ymd(daysAgo(2)),
      credits: { cast: [{ id: 6384, name: "Keanu Reeves", character: "Caché", profile_path: "/keanu.jpg" }], crew: [] },
    });
    await runNaming();
    await groupAndFilter();
  });

  it("movie sheet: an actor without photo has photo null", async () => {
    const { body } = await get("/movies/tmdb:movie:949");
    expect(body.cast[0]).toEqual({ id: "person:1158", name: "Al Pacino", role: "Vincent Hanna", photo: null });
  });

  it("GET /people/{id}: name, photo, visible movies and series, latest release first", async () => {
    const { status, body } = await get("/people/person:6384");
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: "person:6384", name: "Keanu Reeves", photo: img("w185", "/keanu.jpg") });
    expect(body.movies.map((c: { title: string }) => c.title)).toEqual(["Heat", "Matrix"]);
    expect(body.series.map((c: { title: string }) => c.title)).toEqual(["Vincenzo"]);
    expect(body.facts).toBe("3 titres");
    expect((await get("/people/person:1158")).body.facts).toBe("1 titre");
  });

  it("a person without photo: photo null", async () => {
    const { body } = await get("/people/person:1158");
    expect(body).toMatchObject({ id: "person:1158", name: "Al Pacino", photo: null, series: [] });
    expect(body.movies).toHaveLength(1);
  });

  it("404 for an unknown or malformed id", async () => {
    expect((await get("/people/person:1")).status).toBe(404);
    expect((await get("/people/nope")).status).toBe(404);
  });
});

describe("studios and top 10", () => {
  // Seeded after the catalogue tests, whose rows and counts must not see these titles.
  beforeAll(async () => {
    await seedItems([
      { kind: "vod", upstreamId: "p1", name: "|FR| Pixar Un (VF)", cat: "12", tmdbId: 4001, matchStatus: "matched", addedAt: daysAgo(2) },
      { kind: "vod", upstreamId: "p2", name: "|FR| Pixar Caché (VF)", cat: "12", tmdbId: 4002, matchStatus: "matched", hidden: true },
      {
        kind: "series",
        upstreamId: "h1",
        name: "|FR| Série HBO (VF)",
        cat: "30",
        tmdbId: 4003,
        matchStatus: "matched",
        addedAt: daysAgo(2),
      },
    ]);
    const pixar = { id: 3, name: "Pixar", logo_path: "/pixar.png" };
    await seedTmdb("movie", 4001, {
      title: "Pixar Un",
      release_date: ymd(daysAgo(30)),
      backdrop_path: "/pixar-un.jpg",
      production_companies: [pixar],
      credits: { cast: [], crew: [] },
    });
    await seedTmdb("movie", 4002, {
      title: "Pixar Caché",
      release_date: ymd(daysAgo(30)),
      production_companies: [pixar],
      credits: { cast: [], crew: [] },
    });
    await seedTmdb("tv", 4003, {
      name: "Série HBO",
      first_air_date: ymd(daysAgo(30)),
      networks: [{ id: 49, name: "HBO", logo_path: "/hbo.png" }],
    });
    await db.insert(schema.catalogStudios).values([
      { kind: "network", tmdbId: 49, name: "HBO", logoPath: "/hbo.png", position: 1 },
      { kind: "company", tmdbId: 3, name: "Pixar", logoPath: "/pixar.png", position: 2 },
      { kind: "company", tmdbId: 999, name: "Sans titre", logoPath: null, position: 3 },
    ]);
    // Trending ranks: Heat, a title missing from the catalogue, the hidden Pixar, then Matrix.
    await db.insert(schema.cacheTmdbTrending).values([
      { mediaType: "movie", rank: 1, tmdbId: 949 },
      { mediaType: "movie", rank: 2, tmdbId: 123456 },
      { mediaType: "movie", rank: 3, tmdbId: 4002 },
      { mediaType: "movie", rank: 4, tmdbId: 603 },
      { mediaType: "tv", rank: 1, tmdbId: 4003 },
    ]);
    await runNaming();
    await groupAndFilter();
  });

  it("GET /movies/studios and /series/studios: the chosen studios holding visible titles of that kind, in order", async () => {
    expect((await get("/movies/studios")).body).toEqual([
      {
        id: "company:3",
        name: "Pixar",
        logo: img("w300", "/pixar.png"),
        count: 1,
        backdrop: img("w1280", "/pixar-un.jpg"),
      },
    ]);
    expect((await get("/series/studios")).body.map((s: { id: string; count: number }) => [s.id, s.count])).toEqual([["network:49", 1]]);
  });

  it("GET /movies?studio=: the studio's visible titles; 400 when malformed", async () => {
    expect((await get("/movies?studio=company:3")).body.items.map((c: { title: string }) => c.title)).toEqual(["Pixar Un"]);
    expect((await get("/series?studio=network:49")).body.items.map((c: { title: string }) => c.title)).toEqual(["Série HBO"]);
    expect((await get("/movies?studio=pixar")).status).toBe(400);
  });

  it("Top 10 first in the catalogue rows, in TMDB's order, visible titles of the catalogue only", async () => {
    const movies = (await get("/movies")).body;
    expect(movies[0]).toMatchObject({ id: "top10", name: "Top 10 de la semaine", total: 2 });
    expect(movies[0].movies.map((c: { id: string }) => c.id)).toEqual(["tmdb:movie:949", "tmdb:movie:603"]);
    expect(movies[1].id).toBe("recent");
    expect((await get("/series")).body[0].series.map((c: { id: string }) => c.id)).toEqual(["tmdb:tv:4003"]);
  });

  it("admin: suggestions from the catalogue, add, reorder, remove", async () => {
    await db.delete(schema.catalogStudios).where(eq(schema.catalogStudios.tmdbId, 3));
    const suggestions = await studioSuggestions();
    expect(suggestions).toContainEqual({ kind: "company", tmdbId: 3, name: "Pixar", logoPath: "/pixar.png", country: null, count: 1 });
    expect(suggestions.some((s) => s.kind === "network" && s.tmdbId === 49)).toBe(false); // already chosen
    expect((await studioSuggestions(40, "pix")).map((s) => s.name)).toEqual(["Pixar"]); // search by name, any case
    expect(await studioSuggestions(40, "nothing like it")).toEqual([]);
    expect(parseStudioRef("company:3")).toEqual({ kind: "company", tmdbId: 3 });
    expect(parseStudioRef("3")).toBeNull(); // companies and networks are numbered apart
    const pixar = await studioDetail("company", 3);
    expect(pixar).toMatchObject({ name: "Pixar", chosenId: null });
    expect(pixar!.titles).toHaveLength(1);
    expect(pixar!.titles[0].itemId).toEqual(expect.any(Number));
    expect(await studioDetail("company", 424242)).toBeNull();
    expect(await studioDetail("network", 49)).toMatchObject({ name: "HBO", chosenId: expect.any(Number) });
    expect((await studioDetail("network", 49))!.titles).toHaveLength(1);
    expect(await studioDetail("network", 3)).toBeNull(); // companies and networks are numbered apart
    expect(await addStudio("company", 3)).toBe(true);
    expect(await addStudio("company", 424242)).toBe(false);
    let rows = await listStudios();
    expect(rows.map((r) => [r.name, r.movies, r.series])).toEqual([
      ["HBO", 0, 1],
      ["Sans titre", 0, 0],
      ["Pixar", 1, 0],
    ]);
    await moveStudio(rows[2].id, "up");
    rows = await listStudios();
    expect(rows.map((r) => r.name)).toEqual(["HBO", "Pixar", "Sans titre"]);
    await removeStudio(rows[2].id);
    expect((await listStudios()).map((r) => r.name)).toEqual(["HBO", "Pixar"]);
  });
});

describe("« Reprendre » cleanup and watched marks", () => {
  const put = (path: string, body: unknown) => call(path, { method: "PUT", body: JSON.stringify(body) });
  const resumeIds = async () =>
    ((await get("/home")).body.rows.find((r: { id: string }) => r.id === "resume")?.cards ?? []).map((c: { id: string }) => c.id);

  it("DELETE /playback/{id}/progress takes a title out of « Reprendre »", async () => {
    await put("/playback/tmdb:movie:603/progress", { position: 4520, duration: 8280 });
    expect(await resumeIds()).toContain("tmdb:movie:603");
    expect((await call("/playback/tmdb:movie:603/progress", { method: "DELETE" })).status).toBe(204);
    expect(await resumeIds()).not.toContain("tmdb:movie:603");
    expect((await get("/playback/tmdb:movie:603")).body.resume_at).toBeNull();
    expect((await call("/playback/tmdb:movie:999/progress", { method: "DELETE" })).status).toBe(404);
    expect((await call("/playback/live:fr-tf1/progress", { method: "DELETE" })).status).toBe(404);
  });

  it("PUT /playback/{id}/watched marks a movie or an episode, and undoes it", async () => {
    await put("/playback/tmdb:movie:603/progress", { position: 4520, duration: 8280 });
    expect((await put("/playback/tmdb:movie:603/watched", { watched: true })).status).toBe(204);
    expect((await get("/movies/tmdb:movie:603")).body.progress).toEqual({
      position: 8280,
      duration: 8280,
      finished: true,
      resumable: false,
    });
    expect(await resumeIds()).not.toContain("tmdb:movie:603");
    expect((await put("/playback/tmdb:movie:603/watched", { watched: false })).status).toBe(204);
    expect((await get("/movies/tmdb:movie:603")).body.progress).toBeNull();
    expect((await put("/playback/tmdb:movie:603/watched", { watched: "yes" })).status).toBe(400);
    expect((await put("/playback/live:fr-tf1/watched", { watched: true })).status).toBe(404);
  });

  it("on a series id, a whole season at once", async () => {
    expect((await put("/playback/tmdb:tv:1396/watched", { watched: true, season: 1 })).status).toBe(204);
    let sheet = (await get("/series/tmdb:tv:1396")).body;
    const season = (n: number) => sheet.seasons.find((s: { number: number }) => s.number === n);
    expect(season(1).episodes.every((e: { progress: { finished: boolean } | null }) => e.progress?.finished)).toBe(true);
    expect(season(2).episodes.every((e: { progress: unknown }) => e.progress === null)).toBe(true);
    expect(sheet.current_episode).toMatchObject({ season: 2, number: 1 });
    expect((await put("/playback/tmdb:tv:1396/watched", { watched: false, season: 1 })).status).toBe(204);
    sheet = (await get("/series/tmdb:tv:1396")).body;
    expect(season(1).episodes.every((e: { progress: unknown }) => e.progress === null)).toBe(true);
    expect((await put("/playback/tmdb:tv:1396/watched", { watched: true, season: 9 })).status).toBe(404);
  });
});

describe("« Chaînes les plus regardées »", () => {
  const watch = (id: string, body: unknown) => call(`/playback/${id}/watch-time`, { method: "POST", body: JSON.stringify(body) });
  const homeRows = async () => (await get("/home")).body.rows.map((r: { id: string }) => r.id);
  const ranks = async () =>
    Object.fromEntries(
      (await get("/channels")).body
        .flatMap((g: { channels: { id: string; watched_rank?: number }[] }) => g.channels)
        .map((c: { id: string; watched_rank?: number }) => [c.id, c.watched_rank ?? null]),
    );

  it("POST /playback/{id}/watch-time: a channel only, seconds ≥ 0, a report capped at 10 minutes", async () => {
    expect((await watch("live:fr-tf1", { seconds: -1 })).status).toBe(400);
    expect((await watch("live:fr-tf1", {})).status).toBe(400);
    expect((await watch("tmdb:movie:603", { seconds: 30 })).status).toBe(404);
    expect((await watch("live:fr-nope", { seconds: 30 })).status).toBe(404);
    expect((await watch("live:fr-tf1", { seconds: 200 })).status).toBe(204);
    await watch("live:fr-tf1", { seconds: 5000 });
    const rows = await db.select().from(schema.appLiveWatch);
    expect(rows.map((r) => [r.contentKey, r.seconds])).toEqual([["live:fr-tf1", 800]]);
  });

  it("5 minutes over the last 30 days at least, most watched first: a home row after « Reprendre » and a rank on /channels", async () => {
    const day = (n: number) => ymd(daysAgo(n));
    await db.insert(schema.appLiveWatch).values([
      { profileId: PROFILE, contentKey: "live:fr-bein-sports-1", day: day(1), seconds: 2000 },
      // Out of the window: 30 days ago does not count.
      { profileId: PROFILE, contentKey: "live:fr-tf1", day: day(30), seconds: 99999 },
    ]);
    const rows = await homeRows();
    // First, or right after « Reprendre » when something is in progress.
    expect(rows.filter((id: string) => id !== "resume")[0]).toBe("most-watched-channels");
    const row = (await get("/home")).body.rows.find((r: { id: string }) => r.id === "most-watched-channels");
    expect(row).toMatchObject({ kind: "most_watched_channels", title: "Chaînes les plus regardées" });
    expect(row.cards.map((c: { id: string; kind: string }) => [c.id, c.kind])).toEqual([
      ["live:fr-bein-sports-1", "live"],
      ["live:fr-tf1", "live"],
    ]);
    expect(await ranks()).toEqual({ "live:fr-tf1": 2, "live:fr-bein-sports-1": 1 });
  });

  it("below 5 minutes, nothing", async () => {
    await db.delete(schema.appLiveWatch);
    await watch("live:fr-tf1", { seconds: 299 });
    expect(await homeRows()).not.toContain("most-watched-channels");
    expect(await ranks()).toEqual({ "live:fr-tf1": null, "live:fr-bein-sports-1": null });
  });
});

describe("remembered variants", () => {
  type V = { id: string; label: string };
  /** The id of the variant `label` names among those `path` serves (a sheet, a playback). */
  const variantOf = async (path: string, label: string): Promise<string> => {
    const { body } = await get(path);
    return ((body.variants ?? []) as V[]).find((v) => v.label === label)?.id ?? `none:${label}`;
  };
  const put = (id: string, variant: string, profile?: number) =>
    call(`/playback/${id}/variant`, {
      method: "PUT",
      body: JSON.stringify({ variant }),
      headers: profile ? { "x-profile": String(profile) } : {},
    });
  const remembered = async (path: string) => (await get(path)).body.remembered ?? null;

  it("PUT /playback/{id}/variant keeps a movie's choice, served on the sheet, the playback and the home slide; DELETE forgets it", async () => {
    const vost = await variantOf("/movies/tmdb:movie:603", "VOSTF · HD");
    expect((await put("tmdb:movie:603", vost)).status).toBe(204);
    const wire = { id: vost, language: "VOSTFR", quality: "HD", label: "VOSTF · HD" };
    expect(await remembered("/movies/tmdb:movie:603")).toEqual(wire);
    expect(await remembered("/playback/tmdb:movie:603")).toEqual(wire);
    const hero = (await get("/home")).body.heroes.find((h: { play_id: string }) => h.play_id === "tmdb:movie:603");
    expect(hero.remembered).toEqual(wire);
    // The dynamic range and the edition travel too, and the label says them.
    const dv = await variantOf("/movies/tmdb:movie:603", "FR · 4K DV");
    await put("tmdb:movie:603", dv);
    expect(await remembered("/movies/tmdb:movie:603")).toEqual({
      id: dv,
      language: "VF",
      quality: "4K",
      dynamic_range: "DV",
      label: "FR · 4K DV",
    });
    expect((await call("/playback/tmdb:movie:603/variant", { method: "DELETE" })).status).toBe(204);
    expect(await remembered("/movies/tmdb:movie:603")).toBeNull();
    expect(await remembered("/playback/tmdb:movie:603")).toBeNull();
  });

  it("a variant the title does not have, a malformed body, an unknown title", async () => {
    const dv = await variantOf("/movies/tmdb:movie:603", "FR · 4K DV");
    // Another title's variant is not this one's.
    expect((await put("tmdb:movie:949", dv)).status).toBe(400);
    expect((await put("tmdb:movie:603", "src-izzzz")).status).toBe(400);
    expect((await call("/playback/tmdb:movie:603/variant", { method: "PUT", body: JSON.stringify({}) })).status).toBe(400);
    expect((await put("tmdb:movie:999", dv)).status).toBe(404);
    expect((await call("/playback/tmdb:movie:999/variant", { method: "DELETE" })).status).toBe(404);
  });

  it("an episode's choice is the series': the series' stream on its sheet, each episode's own variant under it", async () => {
    const e1 = await variantOf("/playback/tmdb:tv:1396:s01e01", "VOSTF · HD");
    expect((await put("tmdb:tv:1396:s01e01", e1)).status).toBe(204);
    const what = { language: "VOSTFR", quality: "HD", label: "VOSTF · HD" };
    // The sheet names the series' variant, which plays nothing; an episode its own, which plays.
    expect(await remembered("/series/tmdb:tv:1396")).toEqual({ id: await variantOf("/series/tmdb:tv:1396", "VOSTF · HD"), ...what });
    const e2 = await variantOf("/playback/tmdb:tv:1396:s01e02", "VOSTF · HD");
    expect(e2).toMatch(/^src-e/);
    expect(e2).not.toBe(e1);
    expect(await remembered("/playback/tmdb:tv:1396:s01e02")).toEqual({ id: e2, ...what });
    expect((await remembered("/playback/tmdb:tv:1396")).label).toBe("VOSTF · HD");
    // An episode the chosen stream does not have: the choice still says what it was, the app plays the closest.
    const e21 = await get("/playback/tmdb:tv:1396:s02e01");
    expect(e21.body.remembered).toMatchObject(what);
    expect((e21.body.variants as V[]).map((v) => v.id)).not.toContain(e21.body.remembered.id);
    await call("/playback/tmdb:tv:1396:s02e01/variant", { method: "DELETE" });
    expect(await remembered("/series/tmdb:tv:1396")).toBeNull();
    // Picked on the sheet: one of the series' own variants, kept under the series' key; an episode's too, from the player.
    const own = await variantOf("/series/tmdb:tv:1396", "FR · HD");
    expect((await put("tmdb:tv:1396", own)).status).toBe(204);
    expect(await remembered("/series/tmdb:tv:1396")).toMatchObject({ id: own, label: "FR · HD" });
    expect((await put("tmdb:tv:1396", e1)).status).toBe(204);
    expect(await remembered("/series/tmdb:tv:1396")).toMatchObject({ label: "VOSTF · HD" });
    await call("/playback/tmdb:tv:1396/variant", { method: "DELETE" });
  });

  it("a channel's choice rides on /channels and /channels/{id}", async () => {
    const fhd = await variantOf("/channels/live:fr-tf1", "FR · FHD");
    expect((await put("live:fr-tf1", fhd)).status).toBe(204);
    expect(await remembered("/channels/live:fr-tf1")).toMatchObject({ id: fhd, label: "FR · FHD" });
    const tf1 = (await get("/channels")).body
      .flatMap((g: { channels: { id: string }[] }) => g.channels)
      .find((c: { id: string }) => c.id === "live:fr-tf1");
    expect(tf1.remembered).toMatchObject({ id: fhd });
    await call("/playback/live:fr-tf1/variant", { method: "DELETE" });
    expect((await get("/channels/live:fr-tf1")).body).not.toHaveProperty("remembered");
  });

  it("per profile, and nothing while the profile's remember_variants is off", async () => {
    const sara = await createProfile({ name: "Sara", avatar: null });
    await applyFilters({ profileId: sara.id });
    const vost = await variantOf("/movies/tmdb:movie:603", "VOSTF · HD");
    expect((await put("tmdb:movie:603", vost, sara.id)).status).toBe(204);
    expect(await remembered("/movies/tmdb:movie:603")).toBeNull();
    const asSara = async (path: string) => (await bodyOf(await call(path, { headers: { "x-profile": String(sara.id) } }))).remembered;
    expect(await asSara("/movies/tmdb:movie:603")).toMatchObject({ id: vost });
    await call("/profiles/me/settings", {
      method: "PUT",
      body: JSON.stringify({ remember_variants: false }),
      headers: { "x-profile": String(sara.id) },
    });
    expect(await asSara("/movies/tmdb:movie:603")).toBeNull();
    expect((await put("tmdb:movie:603", await variantOf("/movies/tmdb:movie:603", "FR · 4K DV"), sara.id)).status).toBe(204); // accepted, not kept
    await call("/profiles/me/settings", {
      method: "PUT",
      body: JSON.stringify({ remember_variants: true }),
      headers: { "x-profile": String(sara.id) },
    });
    expect(await asSara("/movies/tmdb:movie:603")).toMatchObject({ id: vost });
    await deleteProfile(sara.id);
  });
});

describe("recent channels and most played titles", () => {
  const watch = (id: string, seconds: number) => call(`/playback/${id}/watch-time`, { method: "POST", body: JSON.stringify({ seconds }) });
  const recent = async () =>
    Object.fromEntries(
      (await get("/channels")).body
        .flatMap((g: { channels: { id: string; recent_rank?: number }[] }) => g.channels)
        .map((c: { id: string; recent_rank?: number }) => [c.id, c.recent_rank ?? null]),
    );
  const row = async (id: string) => (await get("/home")).body.rows.find((r: { id: string }) => r.id === id);

  it("recent_rank: the channel left last first, whatever the time spent, across days", async () => {
    await db.delete(schema.appLiveWatch);
    await watch("live:fr-bein-sports-1", 3);
    await watch("live:fr-tf1", 10);
    expect(await recent()).toEqual({ "live:fr-tf1": 1, "live:fr-bein-sports-1": 2 });
    await watch("live:fr-bein-sports-1", 2);
    expect(await recent()).toEqual({ "live:fr-tf1": 2, "live:fr-bein-sports-1": 1 });
    // A day old row keeps its place by its last report.
    await db
      .update(schema.appLiveWatch)
      .set({ day: ymd(daysAgo(1)) })
      .where(eq(schema.appLiveWatch.contentKey, "live:fr-bein-sports-1"));
    await watch("live:fr-bein-sports-1", 1);
    expect(await recent()).toEqual({ "live:fr-tf1": 2, "live:fr-bein-sports-1": 1 });
    await db.delete(schema.appLiveWatch);
    expect(await recent()).toEqual({ "live:fr-tf1": null, "live:fr-bein-sports-1": null });
  });

  it("plays: reports less than 6 h apart are one play; « Vos plus regardés » from two plays of a movie, five episode plays of a series", async () => {
    await db.delete(schema.appPlays);
    const report = (id: string, position: number) =>
      call(`/playback/${id}/progress`, { method: "PUT", body: JSON.stringify({ position, duration: 6000 }) });
    const plays = async (key: string) =>
      (await db.select().from(schema.appPlays).where(eq(schema.appPlays.contentKey, key)))[0]?.plays ?? 0;
    await report("tmdb:movie:949", 100);
    await report("tmdb:movie:949", 200);
    expect(await plays("tmdb:movie:949")).toBe(1);
    expect(await row("most-watched")).toBeUndefined();
    // Seven hours later: a second play.
    await db.update(schema.appPlays).set({ lastAt: new Date(Date.now() - 7 * 3600_000) });
    await report("tmdb:movie:949", 50);
    expect(await plays("tmdb:movie:949")).toBe(2);
    let r = await row("most-watched");
    expect(r).toMatchObject({ kind: "most_watched", title: "Vos plus regardés" });
    expect(r.cards.map((c: { id: string }) => c.id)).toEqual(["tmdb:movie:949"]);
    // A series: its episodes' plays summed, five at least, the most played first.
    for (const ep of ["s01e01", "s01e02", "s02e01"]) await report(`tmdb:tv:1396:${ep}`, 100);
    expect(await row("most-watched")).not.toBeUndefined();
    expect((await row("most-watched")).cards.map((c: { id: string }) => c.id)).toEqual(["tmdb:movie:949"]);
    await db.update(schema.appPlays).set({ plays: 2 }).where(like(schema.appPlays.contentKey, "tmdb:tv:1396:%"));
    r = await row("most-watched");
    expect(r.cards.map((c: { id: string }) => c.id)).toEqual(["tmdb:tv:1396", "tmdb:movie:949"]);
    // « Non vu » forgets the position, not the plays.
    await call("/playback/tmdb:movie:949/watched", { method: "PUT", body: JSON.stringify({ watched: false }) });
    expect(await plays("tmdb:movie:949")).toBe(2);
    await db.delete(schema.appPlays);
  });
});

describe("GET /top-shelf", () => {
  const progressRow = (contentKey: string, position: number, duration: number, updatedAt: Date) => ({
    profileId: PROFILE,
    contentKey,
    position,
    duration,
    finished: position / duration >= 0.9,
    updatedAt,
  });

  it("the last title in progress, a started series with a new episode, then the week's top movies, each once", async () => {
    // The carousel draws the title logo in the image: Heat and Vincenzo get one, Matrix has its own.
    await db.update(schema.catalogTitles).set({ titleLogoPath: "/heat-logo.png" }).where(eq(schema.catalogTitles.key, "tmdb:movie:949"));
    await db.update(schema.catalogTitles).set({ titleLogoPath: "/v-logo.png" }).where(eq(schema.catalogTitles.key, "tmdb:tv:1396"));
    await db.delete(schema.appWatchProgress);
    await db.insert(schema.appWatchProgress).values([
      progressRow("tmdb:movie:603", 1000, 8280, new Date()),
      // Watched long before the series' last arrival: its next episode is new.
      progressRow("tmdb:tv:1396:s01e01", 4800, 4800, new Date("2020-01-01")),
    ]);
    const { status, body } = await get("/top-shelf");
    expect(status).toBe(200);
    expect(
      body.map((i: { reason: string; play_id: string; open_id: string; context: string }) => [i.reason, i.play_id, i.open_id, i.context]),
    ).toEqual([
      ["resume", "tmdb:movie:603", "tmdb:movie:603", "Reprendre · 2 h 01 restantes"],
      ["new_episode", "tmdb:tv:1396:s01e02", "tmdb:tv:1396", "Nouvel épisode · S1 É2"],
      // Matrix is already there: the top movies go on with Heat only.
      ["top", "tmdb:movie:949", "tmdb:movie:949", "N° 1 cette semaine"],
    ]);
    const matrix = await contentOfKey("tmdb:movie:603");
    expect(body[0]).toMatchObject({
      title: "Matrix",
      image: `http://kanstrimi.test/img/shelf/1x/bd.jpg${matrix.titleLogoPath}?layout=2`,
      image_2x: `http://kanstrimi.test/img/shelf/2x/bd.jpg${matrix.titleLogoPath}?layout=2`,
      duration: 8280,
      max_quality: "4K",
    });
    expect(body[1]).toMatchObject({ title: "Vincenzo", image: "http://kanstrimi.test/img/shelf/1x/vb.jpg/v-logo.png?layout=2" });
    // Only those pairs compose: Matrix's backdrop with Vincenzo's logo is no Top Shelf image.
    const { isShelfPair } = await import("..");
    expect(await isShelfPair("bd.jpg", matrix.titleLogoPath!.slice(1))).toBe(true);
    expect(await isShelfPair("vb.jpg", "v-logo.png")).toBe(true);
    expect(await isShelfPair("bd.jpg", "v-logo.png")).toBe(false);

    // The home carousel repeats it without the title in progress: « Reprendre » is a row there.
    const heroes = (await get("/home")).body.heroes;
    expect(heroes.map((h: { tagline: string; play_id: string; item: { id: string } }) => [h.tagline, h.play_id, h.item.id])).toEqual([
      ["SÉRIE · NOUVEL ÉPISODE · S1 É2", "tmdb:tv:1396:s01e02", "tmdb:tv:1396"],
      ["FILM · N° 1 CETTE SEMAINE", "tmdb:movie:949", "tmdb:movie:949"],
      ["FILM · N° 2 CETTE SEMAINE", "tmdb:movie:603", "tmdb:movie:603"],
    ]);
    // Each slide carries the title's logo, drawn in place of the title.
    expect(heroes[0].item.logo).toBe(img("w500", "/v-logo.png"));
    // The iPhone shows the poster full width: a larger size than the rows'.
    expect(heroes[1].item.poster).toMatch(/\/img\/w780\//);
    // Lecture plays the episode, with its own variants.
    expect(heroes[0].episode).toEqual({ season: 1, number: 2, title: "Épisode 2" });
    expect(heroes[0].variants.length).toBeGreaterThan(0);
  });

  it("a title without a TMDB logo is left out: the carousel would show it untitled", async () => {
    await db.update(schema.catalogTitles).set({ titleLogoPath: null }).where(eq(schema.catalogTitles.key, "tmdb:movie:949"));
    expect((await get("/top-shelf")).body.map((i: { open_id: string }) => i.open_id)).not.toContain("tmdb:movie:949");
    await db.update(schema.catalogTitles).set({ titleLogoPath: "/heat-logo.png" }).where(eq(schema.catalogTitles.key, "tmdb:movie:949"));
  });

  it("no new episode once the next one is started, nor when the series has had no arrival since", async () => {
    await call("/playback/tmdb:tv:1396:s01e02/progress", { method: "PUT", body: JSON.stringify({ position: 600, duration: 4680 }) });
    let reasons = (await get("/top-shelf")).body.map((i: { reason: string; play_id: string }) => [i.reason, i.play_id]);
    // The episode just started is now the title in progress.
    expect(reasons[0]).toEqual(["resume", "tmdb:tv:1396:s01e02"]);
    expect(reasons.map((r: string[]) => r[0])).not.toContain("new_episode");
    await db.delete(schema.appWatchProgress).where(eq(schema.appWatchProgress.contentKey, "tmdb:tv:1396:s01e02"));
    await db.delete(schema.appWatchProgress).where(eq(schema.appWatchProgress.contentKey, "tmdb:movie:603"));
    await db.update(schema.appWatchProgress).set({ updatedAt: new Date() });
    reasons = (await get("/top-shelf")).body.map((i: { reason: string }) => i.reason);
    expect(reasons).toEqual(["top", "top"]);
  });

  it("remaining time in French", () => {
    expect(remaining({ position: 0, duration: 2400 })).toBe("40 min restantes");
    expect(remaining({ position: 0, duration: 4080 })).toBe("1 h 08 restantes");
  });
});

describe("« Liste d'attente »: hero and Top Shelf", () => {
  it("an awaited movie that arrived is the hero and heads the Top Shelf until 5 % of it is played", async () => {
    await db.insert(schema.appWaitlist).values({ profileId: PROFILE, contentKey: "tmdb:movie:949", tmdbId: 949, title: "Heat" });
    // Heat is visible already: the next regroup flags it available.
    expect((await groupAndFilter()).waitlist_available).toBe(1);
    expect((await get("/home")).body.heroes[0]).toMatchObject({ tagline: "FILM · ENFIN DISPONIBLE", item: { id: "tmdb:movie:949" } });
    const [first] = (await get("/top-shelf")).body;
    expect([first.reason, first.play_id, first.open_id, first.context]).toEqual([
      "available",
      "tmdb:movie:949",
      "tmdb:movie:949",
      "Enfin disponible",
    ]);
    // Opened a minute: still announced.
    await call("/playback/tmdb:movie:949/progress", { method: "PUT", body: JSON.stringify({ position: 60, duration: 6000 }) });
    expect((await get("/home")).body.heroes[0].item.id).toBe("tmdb:movie:949");
    // Started: « Reprendre » takes it over, the carousel announces it no more.
    await call("/playback/tmdb:movie:949/progress", { method: "PUT", body: JSON.stringify({ position: 600, duration: 6000 }) });
    const { body } = await get("/home");
    expect(body.heroes.map((h: { tagline: string }) => h.tagline)).not.toContain("FILM · ENFIN DISPONIBLE");
    expect(body.rows.find((r: { id: string }) => r.id === "resume").cards.map((c: { id: string }) => c.id)).toContain("tmdb:movie:949");
    expect((await get("/top-shelf")).body.map((i: { reason: string }) => i.reason)).not.toContain("available");
    const [w] = await db.select().from(schema.appWaitlist);
    expect(w.startedAt).not.toBeNull();
    await db.delete(schema.appWaitlist);
    await db.delete(schema.appWatchProgress).where(eq(schema.appWatchProgress.contentKey, "tmdb:movie:949"));
  });
});

describe("guide per quality", () => {
  beforeAll(async () => {
    await seedItems([
      // « TF1 4K » names a guide without programmes: it takes the FHD's, so the channel keeps TF1.fr.
      { kind: "live", upstreamId: "110", name: "|FR| TF1 4K", cat: "20", raw: { num: 3, epg_channel_id: "tf1-4k.fr" } },
      // « M6 4K » has a guide of its own, which is not the HD's.
      { kind: "live", upstreamId: "111", name: "|FR| M6 HD", cat: "20", raw: { num: 6, epg_channel_id: "M6.fr" } },
      { kind: "live", upstreamId: "112", name: "|FR| M6 4K", cat: "20", raw: { num: 7, epg_channel_id: "m6-4k.fr" } },
    ]);
    await seedProgrammes([
      { channelId: "M6.fr", start: -10, end: 50, title: "Météo" },
      { channelId: "m6-4k.fr", start: -10, end: 50, title: "Match en 4K" },
    ]);
    await runNaming();
    await groupAndFilter();
  });

  it("a quality without a guide takes the closest lower one's; one with its own guide keeps it", async () => {
    const channels = (await get("/channels")).body.flatMap((g: { channels: unknown[] }) => g.channels);
    const byName = (n: string) => channels.find((c: { name: string }) => c.name === n);
    const tf1 = byName("TF1");
    expect(tf1.variants.map((v: { label: string }) => v.label)).toEqual(["FR · 4K", "FR · FHD", "FR · HD"]);
    expect(tf1.now.title).toBe("Journal");
    expect(tf1.variants.every((v: object) => !("now" in v))).toBe(true);
    const tf1Content = await contentOfKey(tf1.id);
    expect(tf1Content.epgChannelId).toBe("TF1.fr");

    const m6 = byName("M6");
    expect(m6.now.title).toBe("Match en 4K");
    expect(m6.variants.map((v: { label: string; now?: { title: string } }) => [v.label, v.now?.title])).toEqual([
      ["FR · 4K", undefined],
      ["FR · HD", "Météo"],
    ]);
    expect((await get(`/channels/${m6.id}`)).body.variants[1]).toMatchObject({ has_epg: true, now: { title: "Météo" } });
    expect((await get(`/channels/${m6.id}/programmes?variant=${m6.variants[1].id}`)).body.map((p: { title: string }) => p.title)).toEqual([
      "Météo",
    ]);
    expect((await get(`/channels/${m6.id}/programmes`)).body.map((p: { title: string }) => p.title)).toEqual(["Match en 4K"]);
  });
});

describe("guide of a channel with two languages", () => {
  beforeAll(async () => {
    await seedItems([
      { kind: "live", upstreamId: "120", name: "|FR| Duo VF HD", cat: "20", raw: { num: 8, epg_channel_id: "duo-vf.fr" } },
      { kind: "live", upstreamId: "121", name: "|FR| Duo VO 4K", cat: "20", raw: { num: 9, epg_channel_id: "duo-vo.fr" } },
    ]);
    await seedProgrammes([
      { channelId: "duo-vf.fr", start: -10, end: 50, title: "Version française" },
      { channelId: "duo-vo.fr", start: -10, end: 50, title: "Original version" },
    ]);
    await runNaming();
    await groupAndFilter();
  });

  it("the catalog stores the guide the app serves: the first variant's, best language first", async () => {
    const channels = (await get("/channels")).body.flatMap((g: { channels: unknown[] }) => g.channels);
    const duo = channels.find((c: { name: string }) => c.name === "Duo");
    expect(duo.variants.map((v: { label: string }) => v.label)).toEqual(["FR · HD", "VO · 4K"]);
    expect(duo.now.title).toBe("Version française");
    const content = await contentOfKey(duo.id);
    expect(content.epgChannelId).toBe("duo-vf.fr");
  });
});

describe("errors of /player", () => {
  it("the eleventh pairing request of an address in ten minutes answers 429 too_many_requests", async () => {
    const post = () => call("/devices", { method: "POST", headers: { "x-forwarded-for": "203.0.113.7" } }, false);
    for (let i = 0; i < 10; i++) expect((await post()).status).toBe(201);
    const r = await post();
    expect(r.status).toBe(429);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("too_many_requests");
  });

  it("a series whose episodes cannot be rebuilt, the provider being down and nothing cached, answers 502 upstream", async () => {
    await seedItems([
      { kind: "series", upstreamId: "900", name: "|FR| Sans Reseau (MULTI)", cat: "30", matchStatus: "unmatched", addedAt: new Date() },
    ]);
    await runNaming();
    await groupAndFilter();
    const [content] = await db.select().from(schema.catalogTitles).where(like(schema.catalogTitles.key, "fallback:series:sans-reseau%"));
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    try {
      const r = await call(`/series/${content.key}`);
      expect(r.status).toBe(502);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe("upstream");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("measured quality", () => {
  type V = { id: string; label: string; quality: string; badge: string };
  const variantOf = async (path: string, label: string): Promise<V> =>
    ((await get(path)).body.variants as V[]).find((v) => v.label === label) ?? { id: `none:${label}`, label, quality: "", badge: "" };
  const measure = (id: string, body: unknown) => call(`/playback/${id}/measure`, { method: "POST", body: JSON.stringify(body) });
  const streamOf = async (upstreamId: string, kind: "vod" | "series") => {
    const rows = await db.select().from(schema.xtreamStreams).where(eq(schema.xtreamStreams.upstreamId, upstreamId));
    return rows.find((r) => r.kind === kind)!;
  };
  /** The aggregates follow a measure behind the catalogue's lock: wait for them. */
  const settled = async (done: () => Promise<boolean>) => {
    for (let i = 0; i < 100 && !(await done()); i++) await new Promise((r) => setTimeout(r, 20));
    expect(await done()).toBe(true);
  };
  afterAll(async () => {
    // What the names say again, for the tests that follow.
    await db.update(schema.xtreamStreams).set({ measuredWidth: null, measuredHeight: null, measuredAt: null, announcedQuality: null });
    await db.update(schema.xtreamStreams).set({ title: null });
    await runNaming();
    await groupAndFilter();
  });

  it("the picture a player read is the variant's quality, whatever its name says, and the naming leaves it", async () => {
    const dv = await variantOf("/movies/tmdb:movie:603", "FR · 4K DV");
    expect((await contentOfKey("tmdb:movie:603")).maxQualityRank).toBe(4);
    const first = await measure("tmdb:movie:603", { variant: dv.id, width: 1920, height: 1080 });
    expect(first.status).toBe(200);
    // The quality is another than the one served: the app asks for its variants again.
    expect(await first.json()).toEqual({ quality: "FHD", changed: true });
    expect(await (await measure("tmdb:movie:603", { variant: dv.id, width: 1920, height: 800 })).json()).toEqual({
      quality: "FHD",
      changed: false,
    });
    // Announced 4K, read in 1080p: FHD from now on, on the sheet and in the playback; its dynamic range is still its name's.
    const sheet = (await get("/movies/tmdb:movie:603")).body;
    expect(sheet.variants.find((v: V) => v.id === dv.id)).toMatchObject({ quality: "FHD", badge: "FHD DV", label: "FR · FHD DV" });
    expect(sheet.max_quality).toBe("FHD");
    expect((await get("/playback/tmdb:movie:603")).body.variants.map((v: V) => v.label)).toContain("FR · FHD DV");
    expect(await streamOf("1", "vod")).toMatchObject({
      quality: "FHD",
      qualityRank: 3,
      announcedQuality: "4K",
      measuredWidth: 1920,
      measuredHeight: 800,
    });
    // The title's best quality follows, once the catalogue is free.
    await settled(async () => (await contentOfKey("tmdb:movie:603")).maxQualityRank === 3);
    // The names are read again (a new grammar, a renamed stream): the measure stays, what the name says beside it.
    await db.update(schema.xtreamStreams).set({ title: null }).where(eq(schema.xtreamStreams.upstreamId, "1"));
    await runNaming();
    expect(await streamOf("1", "vod")).toMatchObject({ quality: "FHD", qualityRank: 3, announcedQuality: "4K" });
    // The next playback measures again, and wins again.
    expect((await measure("tmdb:movie:603", { variant: dv.id, width: 3840, height: 1608 })).status).toBe(200);
    expect(await streamOf("1", "vod")).toMatchObject({ quality: "4K", qualityRank: 4, announcedQuality: "4K", measuredHeight: 1608 });
  });

  it("an episode's measure is its series' stream's: every episode under it, and the series' own variant", async () => {
    const e1 = await variantOf("/playback/tmdb:tv:1396:s01e01", "VOSTF · HD");
    expect(await (await measure("tmdb:tv:1396:s01e01", { variant: e1.id, width: 1280, height: 534 })).json()).toEqual({
      quality: "HD",
      changed: false,
    });
    expect((await variantOf("/playback/tmdb:tv:1396:s01e01", "VOSTF · HD")).id).toBe(e1.id);
    expect((await measure("tmdb:tv:1396:s01e01", { variant: e1.id, width: 3840, height: 2160 })).status).toBe(200);
    expect((await variantOf("/playback/tmdb:tv:1396:s01e01", "VOSTF · 4K")).id).toBe(e1.id);
    expect((await variantOf("/playback/tmdb:tv:1396:s01e02", "VOSTF · 4K")).id).toMatch(/^src-e/);
    expect((await variantOf("/series/tmdb:tv:1396", "VOSTF · 4K")).id).toMatch(/^src-i/);
  });

  it("a channel's variant too", async () => {
    const hd = await variantOf("/channels/live:fr-tf1", "FR · HD");
    expect((await measure("live:fr-tf1", { variant: hd.id, width: 720, height: 576 })).status).toBe(200);
    const tf1 = (await get("/channels/live:fr-tf1")).body;
    expect(tf1.variants.find((v: V) => v.id === hd.id)).toMatchObject({ quality: "SD", chip: "SD" });
    expect(tf1.chips).toEqual(["4K", "FHD", "SD"]);
  });

  it("a variant the title does not have, a size that is none, a malformed body, an unknown title", async () => {
    const dv = (await get("/movies/tmdb:movie:603")).body.variants[0] as V;
    expect((await measure("tmdb:movie:949", { variant: dv.id, width: 1920, height: 1080 })).status).toBe(400);
    expect((await measure("tmdb:movie:603", { variant: dv.id, width: 0, height: 1080 })).status).toBe(400);
    expect((await measure("tmdb:movie:603", { variant: dv.id, width: 1920.5, height: 1080 })).status).toBe(400);
    expect((await measure("tmdb:movie:603", { variant: dv.id })).status).toBe(400);
    expect((await measure("tmdb:movie:999", { variant: dv.id, width: 1920, height: 1080 })).status).toBe(404);
  });
});

describe("stream_url", () => {
  it("the provider's own URL, played as is: no redirect through this server", async () => {
    const sheet = (await get("/movies/tmdb:movie:603")).body;
    expect(sheet.variants[0].stream_url).toBe("http://provider.test/movie/u/p/1.mkv");
    const ep = (await get("/series/tmdb:tv:1396")).body.seasons[1].episodes[0].variants[0].stream_url;
    expect(ep).toBe("http://provider.test/series/u/p/e21.mkv");
  });

  it("DELETE /devices/{code}: only its own, then every call is 401", async () => {
    expect((await call("/devices/ZZZZZZ", { method: "DELETE" })).status).toBe(404);
    expect((await call(`/devices/${code}`, { method: "DELETE" })).status).toBe(204);
    expect((await get("/info")).status).toBe(401);
  });
});
