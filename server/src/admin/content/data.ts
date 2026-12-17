import type { Category, Content, IptvorgChannel, Profile, Variant } from "@/db";
import { db, schema, tmdbMediaType } from "@/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { getCachedDetails } from "@/providers/tmdb";
import type { TmdbDetails } from "@/providers/tmdb";
import { accountsById, getSettings } from "@/config";
import {
  type ContentChannel,
  contentById,
  contentChannel,
  defaultProfile,
  epgSourceById,
  iptvChannelById,
  itemById,
  keptBy,
  listProfiles,
  offsetOf,
  offsetRules,
  parseSourceGuideId,
  profileById,
  variantsOfContent,
  visibilityOverrides,
} from "@/catalog";
import type { ProfileVisibility } from "../catalog/visibility";
import { epgIdsOf, favoriteSet, getProgress, type Progress } from "@/player";

/** One provider entry of a content: the row, its category, the TMDB sheet it matched, its iptv-org channel (live). */
export type VariantDetail = {
  item: Variant;
  /** The name of its provider account (Fournisseurs). */
  account: string;
  category: Category | null;
  tmdb: TmdbDetails | null;
  iptv: IptvorgChannel | null;
  /** Profile by profile: what the admin chose by hand, and whether the profile keeps it. */
  visibility: ProfileVisibility[];
};

/** A programme of a channel's guide. */
export type GuideLine = { title: string; startAt: Date; endAt: Date };

/** An EPG id a variant tries, in the app's order (`player`), and what the base holds under it. */
export type GuideCandidate = {
  id: string;
  /** Who gives it: the provider, iptv-org when the provider's names another channel, a fallback source. */
  origin: "provider" | "iptv" | "fallback";
  programmes: number;
  until: Date | null;
  offsetMinutes: number;
};

/** A variant's guide: the ids it tries; `used` is the first with programmes, null when it has none of its own. */
export type VariantGuide = { item: Variant; candidates: GuideCandidate[]; used: string | null };

/**
 * How a channel finds its guide, variant by variant, and every programme stored in the one the page
 * lists (the first variant's that has one). `fallback`: the source completing the provider's.
 */
export type ChannelGuide = {
  variants: VariantGuide[];
  fallback: { sourceId: number; sourceName: string; channelId: string; manual: boolean } | null;
  shown: string | null;
  programmes: GuideLine[];
};

/** An episode in base and what the app recorded of it. */
export type EpisodeLine = { key: string; season: number; number: number; title: string | null; progress: Progress | null };

/** A content and every provider entry under it; `content` is null for an entry not grouped yet. A channel brings its guide. */
export type ContentDetail = {
  content: Content | null;
  variants: VariantDetail[];
  tmdbLang: string;
  guide: ChannelGuide | null;
  /** A channel: what it is in the reference of the channels. */
  channel: ContentChannel | null;
  /** The profile whose list and positions the page shows and edits (`?profile=`, else the default one), among all of them. */
  profile: Profile;
  profiles: Profile[];
  /** In the profile's « Ma liste ». */
  favorite: boolean;
  /** What is seen of it: a movie is one, a series its episodes in base (none before it is first opened); null for a channel. */
  watched: { seen: number; total: number } | null;
  /** A series' episodes in base, in order. */
  episodes: EpisodeLine[];
};

/** What the base holds per guide id: how many programmes, until when. */
async function guideStats(ids: string[]): Promise<Map<string, { programmes: number; until: Date }>> {
  if (!ids.length) return new Map();
  const p = schema.cacheEpgProgrammes;
  const rows = await db
    .select({ id: p.channelId, programmes: sql<number>`count(*)::int`, until: sql<Date>`max(${p.endAt})` })
    .from(p)
    .where(inArray(p.channelId, ids))
    .groupBy(p.channelId);
  return new Map(rows.map((r) => [r.id, { programmes: r.programmes, until: new Date(r.until) }]));
}

async function fallbackOf(c: Content): Promise<ChannelGuide["fallback"]> {
  const ref = c.epgFallbackId ? parseSourceGuideId(c.epgFallbackId) : null;
  if (!ref) return null;
  const l = schema.catalogChannelGuides;
  const [source, [link]] = await Promise.all([
    epgSourceById(ref.sourceId),
    db
      .select()
      .from(l)
      .where(and(eq(l.sourceId, ref.sourceId), eq(l.channelId, c.id))),
  ]);
  return { ...ref, sourceName: source?.name ?? `source ${ref.sourceId}`, manual: link?.guideId === ref.channelId };
}

async function guideOf(c: Content, items: Variant[]): Promise<ChannelGuide | null> {
  if (c.kind !== "live") return null;
  // The app's order: the variant's own ids, then the channel's fallback (`player/channels.ts`).
  const ids = items.map((it): Pick<GuideCandidate, "id" | "origin">[] => [
    ...epgIdsOf(it).map((id) => ({ id, origin: id === it.raw.epg_channel_id ? ("provider" as const) : ("iptv" as const) })),
    ...(c.epgFallbackId ? [{ id: c.epgFallbackId, origin: "fallback" as const }] : []),
  ]);
  const [stats, rules, fallback] = await Promise.all([guideStats([...new Set(ids.flat().map((x) => x.id))]), offsetRules(), fallbackOf(c)]);
  const variants = items.map((item, i) => {
    const candidates = ids[i].map((x) => ({
      ...x,
      programmes: stats.get(x.id)?.programmes ?? 0,
      until: stats.get(x.id)?.until ?? null,
      offsetMinutes: offsetOf(rules, x.id),
    }));
    return { item, candidates, used: candidates.find((x) => x.programmes)?.id ?? null };
  });
  const shown = variants.find((v) => v.used)?.used ?? null;
  const p = schema.cacheEpgProgrammes;
  const programmes = shown
    ? await db.select({ title: p.title, startAt: p.startAt, endAt: p.endAt }).from(p).where(eq(p.channelId, shown)).orderBy(asc(p.startAt))
    : [];
  return { variants, fallback, shown, programmes };
}

async function variantDetails(items: Variant[], tmdbLang: string, profiles: Profile[]): Promise<VariantDetail[]> {
  if (!items.length) return [];
  const ids = items.map((it) => it.id);
  const [cats, accounts, overrides, kept] = await Promise.all([
    db.select().from(schema.xtreamCategories).where(eq(schema.xtreamCategories.kind, items[0].kind)),
    accountsById(),
    visibilityOverrides(ids),
    keptBy(ids),
  ]);
  const catOf = new Map(cats.map((c) => [`${c.accountId}:${c.xtreamId}`, c]));
  return Promise.all(
    items.map(async (item) => ({
      item,
      account: accounts.get(item.accountId)?.name ?? `compte ${item.accountId}`,
      category: item.categoryXtreamId ? (catOf.get(`${item.accountId}:${item.categoryXtreamId}`) ?? null) : null,
      tmdb: item.tmdbId && item.kind !== "live" ? await getCachedDetails(tmdbMediaType(item.kind), item.tmdbId, tmdbLang) : null,
      iptv: item.kind === "live" ? await iptvChannelById(item.iptvId) : null,
      visibility: profiles.map((profile): ProfileVisibility => {
        const byHand = overrides.get(item.id)?.get(profile.id);
        return {
          profile,
          choice: byHand === undefined ? "auto" : byHand ? "visible" : "hidden",
          kept: kept.get(item.id)?.has(profile.id) ?? false,
        };
      }),
    })),
  );
}

async function watchedOf(profileId: number, c: Content): Promise<Pick<ContentDetail, "watched" | "episodes">> {
  if (c.kind === "live") return { watched: null, episodes: [] };
  if (c.kind === "vod")
    return { watched: { seen: (await getProgress(profileId, [c.key])).get(c.key)?.finished ? 1 : 0, total: 1 }, episodes: [] };
  const e = schema.catalogEpisodes;
  const rows = await db
    .select({ key: e.key, season: e.season, number: e.number, title: e.title })
    .from(e)
    .where(eq(e.titleId, c.id))
    .orderBy(asc(e.season), asc(e.number));
  const progress = await getProgress(
    profileId,
    rows.map((r) => r.key),
  );
  const episodes = rows.map((r) => ({ ...r, progress: progress.get(r.key) ?? null }));
  return { watched: { seen: episodes.filter((x) => x.progress?.finished).length, total: episodes.length }, episodes };
}

/** An episode of this series, by its key. */
export async function episodeOf(contentId: number, key: string) {
  const e = schema.catalogEpisodes;
  const [row] = await db
    .select({ key: e.key, season: e.season, number: e.number })
    .from(e)
    .where(and(eq(e.titleId, contentId), eq(e.key, key)));
  return row ?? null;
}

/** The profile a page acts for: `?profile=` when it names one, else the default one. */
export async function profileOfQuery(id: number | undefined): Promise<Profile> {
  return (id ? await profileById(id) : null) ?? (await defaultProfile());
}

export async function contentDetail(id: number, profile: Profile): Promise<ContentDetail | null> {
  const content = await contentById(id);
  if (!content) return null;
  const tmdbLang = (await getSettings()).tmdb_language;
  const [items, profiles] = await Promise.all([variantsOfContent(content.id), listProfiles()]);
  const [variants, guide, favorites, watched, channel] = await Promise.all([
    variantDetails(items, tmdbLang, profiles),
    guideOf(content, items),
    favoriteSet(profile.id),
    watchedOf(profile.id, content),
    content.kind === "live" ? contentChannel(content.id) : null,
  ]);
  return { content, variants, tmdbLang, guide, profile, profiles, favorite: favorites.has(content.key), channel, ...watched };
}

/** An entry the grouping has not placed yet: the page shows it alone. */
export async function orphanDetail(itemId: number, profile: Profile): Promise<ContentDetail | null> {
  const item = await itemById(itemId);
  if (!item) return null;
  const tmdbLang = (await getSettings()).tmdb_language;
  const profiles = await listProfiles();
  return {
    content: null,
    variants: await variantDetails([item], tmdbLang, profiles),
    tmdbLang,
    guide: null,
    channel: null,
    profile,
    profiles,
    favorite: false,
    watched: null,
    episodes: [],
  };
}
