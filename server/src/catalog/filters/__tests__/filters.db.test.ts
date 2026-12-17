import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, schema, variants as vr, type Kind } from "@/db";
import {
  compileQuery,
  contentSource,
  createProfile,
  defaultProfile,
  deleteProfile,
  filterLanguages,
  listProfiles,
  setDefaultProfile,
} from "@/catalog";
import { PROFILE, resetDb, closeDb, knowChannels, seedCategories, seedItems } from "@/test/db";
import { runGrouping, runNaming } from "../../grouping/group";
import { attachTitles } from "../../matching";
import { filtersPending, listFilters, previewFilter, saveFilter } from "../filters";
import { applyFilters } from "../apply";
import { liveChannels } from "../../live-tree";

beforeAll(async () => {
  await resetDb();
  await seedCategories([
    { kind: "vod", xtreamId: "10", name: "FILMS" },
    { kind: "vod", xtreamId: "13", name: "ADULTES XXX" },
    { kind: "live", xtreamId: "20", name: "ITALY | TV" },
  ]);
  await seedItems([
    { kind: "vod", upstreamId: "1", name: "|FR| Matrix", cat: "10" },
    { kind: "vod", upstreamId: "2", name: "|IT| Heat", cat: "10" },
    { kind: "vod", upstreamId: "3", name: "|FR| Clan of Violence", cat: "13" },
    { kind: "live", upstreamId: "100", name: "|IT| RAI 1", cat: "20" },
    { kind: "live", upstreamId: "101", name: "|FR| TF1" },
  ]);
  await runNaming();
  await knowChannels();
  await attachTitles();
  await runGrouping();
  await applyFilters();
});
afterAll(closeDb);

/** The titles of the visible contents of `kind`. */
const visible = async (kind: Kind) =>
  (await db.select(contentSource(kind).fields).from(contentSource(kind).table).where(contentSource(kind).ofKind))
    .filter((c) => c.visible)
    .map((c) => c.title)
    .sort();
/** The xtream ids of the versions of `kind` the filter leaves out. */
const left = async (kind: Kind) =>
  (await db.select().from(vr).where(eq(vr.kind, kind)))
    .filter((v) => v.filtered !== false)
    .map((v) => v.upstreamId)
    .sort();
/** Saved then applied: what a pass from « Filtres » does. */
async function filter(kind: Kind, query: string) {
  expect(await saveFilter(PROFILE, kind, query)).toBeNull();
  await applyFilters();
}
/** The queries of the profile's filters by kind, the empty ones (« everything ») left out. */
const queries = async () =>
  Object.fromEntries(
    Object.entries(await listFilters(PROFILE))
      .filter(([, f]) => f?.query)
      .map(([k, f]) => [k, f!.query]),
  );

describe("filters", () => {
  it("previews what a query would keep, contents and versions, and says what is wrong", async () => {
    expect(await previewFilter("vod", 'xtream.marché:"fr"')).toEqual({
      versions: 3,
      keptVersions: 2,
      contents: 3,
      keptContents: 2,
      kept: ["Clan of Violence", "Matrix"],
      left: ["Heat"],
    });
    expect(await previewFilter("live", "catalogue.titre:matrix")).toMatchObject({ keptContents: 0, left: ["RAI 1", "TF1"] });
    expect(await previewFilter("vod", "genr:x")).toMatchObject({ error: expect.stringContaining("voulais-tu catalogue.genre") });
    expect(await saveFilter(PROFILE, "vod", "catalogue.visible:non")).toContain("recherches");
    expect(await saveFilter(PROFILE, "live", "catalogue.genre:anim")).toContain("qu'aux films et aux séries"); // each kind its own fields
    expect(await saveFilter(PROFILE, "vod", "catalogue.titre:/(?<x>FR)/")).toContain("régulière"); // JavaScript takes it, Postgres does not
    expect(await queries()).toEqual({});
  });

  it("saving only marks the filters pending; the filters step keeps what matches", async () => {
    expect(await saveFilter(PROFILE, "live", 'xtream.marché:"fr"')).toBeNull();
    expect(await filtersPending()).toBe(true);
    expect(await filtersPending(PROFILE)).toBe(true);
    expect(await visible("live")).toEqual(["RAI 1", "TF1"]); // not applied yet
    await applyFilters();
    expect(await filtersPending()).toBe(false);
    expect(await visible("live")).toEqual(["TF1"]);
    expect(await left("live")).toEqual(["100"]); // RAI's only version
    expect(await saveFilter(PROFILE, "live", ' xtream.marché:"fr" ')).toBeNull();
    expect(await filtersPending()).toBe(false); // the same query
    await filter("live", ""); // no filter: everything kept
    expect(await queries()).toEqual({});
    expect(await visible("live")).toEqual(["RAI 1", "TF1"]);
  });

  it("a filter switched off keeps its query and lets everything through; switched back on, it judges again", async () => {
    await filter("live", 'xtream.marché:"fr"');
    expect(await visible("live")).toEqual(["TF1"]);
    expect(await saveFilter(PROFILE, "live", 'xtream.marché:"fr"', false)).toBeNull();
    expect(await filtersPending(PROFILE)).toBe(true);
    expect(await queries()).toEqual({ live: 'xtream.marché:"fr"' }); // the query stays
    await applyFilters();
    expect(await visible("live")).toEqual(["RAI 1", "TF1"]);
    // Rewritten while off: it judges the same, nothing to apply; a plain save leaves it off.
    expect(await saveFilter(PROFILE, "live", 'xtream.marché:"it"')).toBeNull();
    expect(await filtersPending(PROFILE)).toBe(false);
    expect((await listFilters(PROFILE)).live).toMatchObject({ query: 'xtream.marché:"it"', enabled: false });
    expect(await saveFilter(PROFILE, "live", "catalogue.titre:/(/", true)).toContain("colonne"); // still checked
    expect(await saveFilter(PROFILE, "live", 'xtream.marché:"fr"', true)).toBeNull();
    expect(await filtersPending(PROFILE)).toBe(true);
    await applyFilters();
    expect(await visible("live")).toEqual(["TF1"]);
    await filter("live", "");
  });

  it("judges version by version: a content keeps the versions that pass, or disappears", async () => {
    await filter("vod", 'xtream.marché:"fr" || catalogue.titre:heat');
    expect(await visible("vod")).toEqual(["Clan of Violence", "Heat", "Matrix"]);
    await filter("vod", 'xtream.marché:"fr"');
    expect(await left("vod")).toEqual(["2"]);
    expect(await visible("vod")).toEqual(["Clan of Violence", "Matrix"]);
    await filter("vod", "-matrix"); // a content field: all its versions together
    expect(await visible("vod")).toEqual(["Clan of Violence", "Heat"]);
    await filter("vod", "");
    expect(await visible("vod")).toEqual(["Clan of Violence", "Heat", "Matrix"]);
  });

  it("a version the filter has not seen is left out until it judges it", async () => {
    await seedItems([{ kind: "vod", upstreamId: "4", name: "|FR| Heat 2" }]);
    await runNaming();
    await attachTitles();
    await runGrouping();
    const [fresh] = await db.select().from(vr).where(eq(vr.upstreamId, "4"));
    expect(fresh.filtered).toBeNull();
    expect(await visible("vod")).not.toContain("Heat 2");
    await applyFilters();
    expect(await visible("vod")).toContain("Heat 2");
  });

  it("the admin's searches see the filters' verdict", async () => {
    await filter("live", 'xtream.marché:"fr"');
    const where = compileQuery("visible:oui", { kind: "live", lang: "fr-FR" })!;
    expect((await liveChannels(where, { offset: 0, limit: 10 })).map((c) => c.name)).toEqual(["TF1"]);
    await filter("live", "");
  });

  it("a filter that no longer compiles leaves its kind as it was", async () => {
    await filter("live", 'xtream.marché:"fr"');
    // Saved before a check existed: skipped, the step does not fail.
    await db.update(schema.appProfileFilters).set({ query: "catalogue.titre:/(?<x>FR)/" }).where(eq(schema.appProfileFilters.kind, "live"));
    await expect(applyFilters()).resolves.toBeTruthy();
    expect(await visible("live")).toEqual(["TF1"]);
    await db.delete(schema.appProfileFilters);
    await applyFilters();
  });
});

/** The titles of `kind` a profile sees. */
const seenBy = async (profileId: number, kind: Kind) =>
  (kind === "live"
    ? await db
        .select({ title: schema.catalogChannels.name })
        .from(schema.catalogChannels)
        .innerJoin(schema.appProfileChannels, eq(schema.appProfileChannels.channelId, schema.catalogChannels.id))
        .where(eq(schema.appProfileChannels.profileId, profileId))
    : await db
        .select({ title: schema.catalogTitles.title })
        .from(schema.catalogTitles)
        .innerJoin(schema.appProfileTitles, eq(schema.appProfileTitles.titleId, schema.catalogTitles.id))
        .where(and(eq(schema.appProfileTitles.profileId, profileId), eq(schema.catalogTitles.kind, kind)))
  )
    .map((r) => r.title)
    .sort();

describe("profiles", () => {
  it("each profile is judged by its own filters; a profile without one sees everything; the catalogue is their union", async () => {
    const teen = await createProfile({ name: "Ado", avatar: null });
    expect((await listProfiles()).map((p) => [p.name, p.isDefault])).toEqual([
      ["Hakim", true],
      ["Ado", false],
    ]);
    // Just created, not judged yet: sees nothing until the step runs for it.
    expect(await seenBy(teen.id, "vod")).toEqual([]);
    await applyFilters({ profileId: teen.id });
    expect(await seenBy(teen.id, "vod")).toEqual(["Clan of Violence", "Heat", "Heat 2", "Matrix"]);

    await filter("vod", 'xtream.marché:"fr"'); // the default profile's
    expect(await seenBy(PROFILE, "vod")).toEqual(["Clan of Violence", "Heat 2", "Matrix"]);
    expect(await seenBy(teen.id, "vod")).toEqual(["Clan of Violence", "Heat", "Heat 2", "Matrix"]); // sees everything
    expect(await left("vod")).toEqual([]); // kept by the teen: the union keeps it
    expect(await visible("vod")).toEqual(["Clan of Violence", "Heat", "Heat 2", "Matrix"]);

    expect(await saveFilter(teen.id, "vod", "catalogue.titre:heat")).toBeNull();
    expect(await filtersPending(teen.id)).toBe(true);
    expect(await filtersPending(PROFILE)).toBe(false);
    await applyFilters({ profileId: teen.id });
    expect(await filtersPending()).toBe(false);
    expect(await seenBy(teen.id, "vod")).toEqual(["Heat", "Heat 2"]);
    expect(await seenBy(PROFILE, "vod")).toEqual(["Clan of Violence", "Heat 2", "Matrix"]);
    expect(await visible("vod")).toEqual(["Clan of Violence", "Heat", "Heat 2", "Matrix"]);

    // Nobody keeps the Italian Heat any more: the union leaves it out.
    expect(await saveFilter(teen.id, "vod", 'catalogue.titre:heat && xtream.marché:"fr"')).toBeNull();
    await applyFilters();
    expect(await left("vod")).toEqual(["2"]);
    expect(await visible("vod")).toEqual(["Clan of Violence", "Heat 2", "Matrix"]);
    expect(await seenBy(teen.id, "vod")).toEqual(["Heat 2"]);
  });

  it("the default profile moves and cannot be deleted; a deleted profile takes its verdicts along", async () => {
    const [teen] = (await listProfiles()).filter((p) => !p.isDefault);
    expect(await deleteProfile(PROFILE)).toBe("default");
    expect(await setDefaultProfile(teen.id)).toBe(true);
    expect((await defaultProfile()).name).toBe("Ado");
    expect(await deleteProfile(teen.id)).toBe("default");
    expect(await setDefaultProfile(PROFILE)).toBe(true);
    expect(await deleteProfile(teen.id)).toBe("deleted");
    expect(await deleteProfile(teen.id)).toBe("unknown");
    expect(await db.select().from(schema.appProfileTitles).where(eq(schema.appProfileTitles.profileId, teen.id))).toEqual([]);
    expect(await db.select().from(schema.appProfileChannels).where(eq(schema.appProfileChannels.profileId, teen.id))).toEqual([]);
    expect(await db.select().from(schema.appProfileStreams).where(eq(schema.appProfileStreams.profileId, teen.id))).toEqual([]);
    // The verdicts of a gone profile leave the union at the next step.
    await filter("vod", "");
    expect(await visible("vod")).toEqual(["Clan of Violence", "Heat", "Heat 2", "Matrix"]);
    expect(await createProfile({ name: " Hakim ", avatar: null }).catch((e) => e.message)).toContain("déjà");
  });
});

describe("filterLanguages", () => {
  it("reads the languages a filter names, in their order; negations and groups left out; the default otherwise", () => {
    expect(filterLanguages('xtream.langue:"it","vf" && xtream.marché:"fr"')).toEqual(["IT", "VF"]);
    expect(filterLanguages('(xtream.lang:vostfr || xtream.langue:"vf") && -xtream.langue:"ar"')).toEqual(["VOSTFR", "VF"]);
    expect(filterLanguages('-(xtream.langue:"vo") && catalogue.titre:heat')).toEqual(["VF", "VOSTFR", "VO"]);
    expect(filterLanguages("")).toEqual(["VF", "VOSTFR", "VO"]);
    expect(filterLanguages("catalogue.titre:/(/")).toEqual(["VF", "VOSTFR", "VO"]);
  });
});
