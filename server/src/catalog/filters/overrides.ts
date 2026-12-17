import { and, eq, inArray } from "drizzle-orm";
import { db, schema } from "@/db";
import { describeError } from "@/shared";
import { applyFilters } from "./apply";

/**
 * A variant shown to a profile or hidden from it by hand, whatever its filter says: the admin's choice on
 * a content's page, kept in `app_profile_stream_overrides` and read by the `filters` step before the filter.
 */

/** What the admin chose for a profile: `visible` shown, `hidden` never, `auto` its filter decides. */
export type VisibilityChoice = "auto" | "visible" | "hidden";
export const VISIBILITY_CHOICES: readonly VisibilityChoice[] = ["auto", "visible", "hidden"];

const o = schema.appProfileStreamOverrides;

/** The choices by hand for these variants: variant id → profile id → shown (true) or hidden (false). */
export async function visibilityOverrides(xtreamIds: number[]): Promise<Map<number, Map<number, boolean>>> {
  const out = new Map<number, Map<number, boolean>>();
  if (!xtreamIds.length) return out;
  for (const row of await db.select().from(o).where(inArray(o.xtreamId, xtreamIds))) {
    const mine = out.get(row.xtreamId) ?? new Map<number, boolean>();
    mine.set(row.profileId, row.visible);
    out.set(row.xtreamId, mine);
  }
  return out;
}

/** The profiles that keep each of these variants today (`app_profile_streams`): variant id → profile ids. */
export async function keptBy(xtreamIds: number[]): Promise<Map<number, Set<number>>> {
  const out = new Map<number, Set<number>>();
  if (!xtreamIds.length) return out;
  const k = schema.appProfileStreams;
  for (const row of await db.select().from(k).where(inArray(k.xtreamId, xtreamIds))) {
    const mine = out.get(row.xtreamId) ?? new Set<number>();
    mine.add(row.profileId);
    out.set(row.xtreamId, mine);
  }
  return out;
}

/**
 * The admin's choice for a variant and these profiles. Its content is judged again at once: awaited
 * when `wait` (the page that reloads shows the verdict), in the background otherwise (behind a pipeline
 * run, the click never waits for it). False for a variant that does not exist.
 */
export async function setVisibilityOverride(
  xtreamId: number,
  profileIds: number[],
  choice: VisibilityChoice,
  opts: { wait?: boolean } = {},
): Promise<boolean> {
  const v = schema.catalogStreams;
  const [row] = await db.select({ titleId: v.titleId, channelId: v.channelId }).from(v).where(eq(v.xtreamId, xtreamId));
  if (!row) return false;
  if (!profileIds.length) return true;
  if (choice === "auto") await db.delete(o).where(and(eq(o.xtreamId, xtreamId), inArray(o.profileId, profileIds)));
  else {
    const visible = choice === "visible";
    await db
      .insert(o)
      .values(profileIds.map((profileId) => ({ xtreamId, profileId, visible })))
      .onConflictDoUpdate({ target: [o.xtreamId, o.profileId], set: { visible } });
  }
  const contentId = row.titleId ?? row.channelId;
  if (contentId == null) return true; // not grouped yet: judged with its content, at the next pass
  const judged = applyFilters({ contentIds: [contentId] });
  if (opts.wait) await judged;
  else void judged.catch((e) => console.error(`[visibilité] jugement du contenu ${contentId} échoué : ${describeError(e)}`));
  return true;
}
