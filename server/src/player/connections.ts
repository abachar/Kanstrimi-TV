import { Hono } from "hono";
import { z } from "zod";
import { inArray } from "drizzle-orm";
import { db, schema } from "@/db";
import { parseKey } from "@/catalog";
import type { Env, RestContext } from "./context";
import { fail, json, noContent } from "./http";
import { contentByKey } from "./contents";
import { episodeCode } from "./cards";
import { parseVariantId } from "./variants";
import type { Connection } from "./types";

/**
 * One stream at a time per provider account: a second one, from another home device, gets everyone blocked by the
 * provider for a while. Each player of an app (the big video, the Apple TV vignette, the Direct preview) is a session
 * that holds the account it plays from: it asks before it opens a stream (`PUT /connections/{session}`), asks again
 * every 30 s while it plays, and lets go when it stops (`DELETE`). A session that stops asking lets go by itself
 * after `TTL_MS`. Kept in memory: after a restart, the next asks of each player hold their accounts again.
 *
 * The app sends the variant it wants, then the ones it would accept instead, in its order. The first one is granted
 * unless another device plays from its account; a session of the same device gives way (the app closes its own
 * vignette or preview, as it did alone). The others are granted only on an account nobody holds. None: `busy`, which
 * says who plays.
 */

export const TTL_MS = 90_000;

type Hold = {
  deviceId: number;
  session: string;
  accountId: number;
  variant: string;
  key: string;
  /** « Lina regarde « Dune » sur « iPhone » »: who plays, as the busy message and the admin say it. */
  who: { profile: string; device: string; title: string };
  expiresAt: number;
};

const holds = new Map<string, Hold>();
const holderText = (h: Hold["who"]) => `${h.profile} regarde « ${h.title} » sur « ${h.device} »`;
const slot = (deviceId: number, session: string) => `${deviceId}:${session}`;

function purge(now = Date.now()) {
  for (const [k, h] of holds) if (h.expiresAt <= now) holds.delete(k);
}

/** Who plays from each account right now, for the admin (Fournisseurs): « Lina regarde « Dune » sur « iPhone » ». */
export function playingByAccount(now = Date.now()): Map<number, string[]> {
  purge(now);
  const out = new Map<number, string[]>();
  for (const h of holds.values()) out.set(h.accountId, [...(out.get(h.accountId) ?? []), holderText(h.who)]);
  return out;
}

/** For the tests: nothing held. */
export function resetConnections() {
  holds.clear();
}

export type Candidate = { variant: string; accountId: number };
type Busy = { accountId: number; holder: Hold["who"] };
/** `redirected`: the account of the variant wanted, and who holds it, when another one was granted. */
export type Claim = { granted: Candidate; redirected: Busy | null } | { busy: Busy[] };

/**
 * The decision alone, on the holds in memory: the variant `candidates[0]` unless another device holds its account
 * (another session of the device gives way), else the first one on an account nobody else holds.
 */
export function claim(
  device: { id: number },
  session: string,
  key: string,
  candidates: Candidate[],
  who: Hold["who"],
  now = Date.now(),
): Claim {
  purge(now);
  const me = slot(device.id, session);
  const others = (accountId: number) => [...holds.entries()].filter(([k, h]) => k !== me && h.accountId === accountId);
  const granted = candidates.find((c, i) => {
    const held = others(c.accountId);
    return i === 0 ? held.every(([, h]) => h.deviceId === device.id) : held.length === 0;
  });
  // Who blocks an account: another device first (the one the provider counts), else a session of this one.
  const blocker = (accountId: number): Busy | null => {
    const held = others(accountId).map(([, h]) => h);
    const h = held.find((x) => x.deviceId !== device.id) ?? held[0];
    return h ? { accountId, holder: h.who } : null;
  };
  if (!granted) return { busy: [...new Set(candidates.map((c) => c.accountId))].flatMap((a) => blocker(a) ?? []) };
  const redirected = granted === candidates[0] ? null : blocker(candidates[0].accountId);
  for (const [k] of others(granted.accountId)) holds.delete(k);
  holds.set(me, {
    deviceId: device.id,
    session,
    accountId: granted.accountId,
    variant: granted.variant,
    key,
    who,
    expiresAt: now + TTL_MS,
  });
  return { granted, redirected };
}

export function release(device: { id: number }, session: string) {
  holds.delete(slot(device.id, session));
}

/** The account each variant id plays from, in the order given; unknown ids left out. */
async function candidatesOf(ids: string[]): Promise<Candidate[]> {
  const parsed = ids.map((id) => ({ id, p: parseVariantId(id) }));
  const episodeIds = parsed.flatMap(({ p }) => (p?.kind === "episode" ? [p.id] : []));
  const episodes = episodeIds.length
    ? await db
        .select({ id: schema.catalogEpisodeSources.id, streamId: schema.catalogEpisodeSources.xtreamId })
        .from(schema.catalogEpisodeSources)
        .where(inArray(schema.catalogEpisodeSources.id, episodeIds))
    : [];
  const streamOfEpisode = new Map(episodes.map((e) => [e.id, e.streamId]));
  const streamIds = parsed.map(({ p }) => (!p ? undefined : p.kind === "item" ? p.id : streamOfEpisode.get(p.id)));
  const known = [...new Set(streamIds.filter((x): x is number => x !== undefined))];
  const streams = known.length
    ? await db
        .select({ id: schema.xtreamStreams.id, accountId: schema.xtreamStreams.accountId })
        .from(schema.xtreamStreams)
        .where(inArray(schema.xtreamStreams.id, known))
    : [];
  const accountOf = new Map(streams.map((s) => [s.id, s.accountId]));
  return parsed.flatMap(({ id }, i) => {
    const accountId = streamIds[i] === undefined ? undefined : accountOf.get(streamIds[i]);
    return accountId === undefined ? [] : [{ variant: id, accountId }];
  });
}

/** What plays, as a person reads it: « Dune », « Breaking Bad S1 · É2 », « TF1 ». */
async function titleOf(ctx: RestContext, key: string): Promise<string> {
  const parsed = parseKey(key);
  const content = parsed ? await contentByKey(ctx, parsed.seriesKey) : null;
  if (!content) return "un titre";
  return parsed?.episode !== undefined && parsed.season !== undefined
    ? `${content.title} ${episodeCode(parsed.season, parsed.episode)}`
    : content.title;
}

const providerName = (ctx: RestContext, accountId: number) => ctx.accounts.get(accountId)?.name ?? "Ce fournisseur";

/** Why nothing can open: who holds each provider of the title. */
export function busyMessage(ctx: RestContext, busy: Busy[]): string {
  if (busy.length === 1) {
    const [b] = busy;
    return `${providerName(ctx, b.accountId)} est déjà pris : ${holderText(b.holder)}. Un seul flux à la fois chez ce fournisseur.`;
  }
  const list = busy.map((b) => `${providerName(ctx, b.accountId)} (${holderText(b.holder)})`).join(", ");
  return `Tous les fournisseurs de ce titre sont pris : ${list}. Un seul flux à la fois chez chacun.`;
}

const SESSION = /^[A-Za-z0-9-]{8,64}$/;
const claimBody = z.object({
  id: z.string().min(1).max(200),
  variants: z.array(z.string().min(1).max(200)).min(1).max(200),
});

/**
 * `PUT /connections/{session}` `{ id, variants }`: the variant to open (the first one, or one the app listed after it
 * on a free provider, `notice` then saying why), or 409 `busy`. Sent again every 30 s while it plays.
 * `DELETE /connections/{session}`: the player stopped.
 */
export const connectionRoutes = new Hono<Env>();

connectionRoutes.put("/:session", async (c) => {
  const session = c.req.param("session");
  if (!SESSION.test(session)) return fail("bad_request", "Session invalide");
  const body = claimBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return fail("bad_request", "id (contenu) et variants (identifiants, le voulu d'abord) attendus");
  const ctx = c.get("ctx");
  const device = c.get("device");
  const candidates = await candidatesOf(body.data.variants);
  if (candidates[0]?.variant !== body.data.variants[0]) return fail("bad_request", "Variante inconnue");
  const who = { profile: ctx.profile.name, device: device.name ?? "un autre appareil", title: await titleOf(ctx, body.data.id) };
  const result = claim(device, session, body.data.id, candidates, who);
  if ("busy" in result) return fail("busy", busyMessage(ctx, result.busy));
  const r = result.redirected;
  const notice = r
    ? `${providerName(ctx, r.accountId)} est pris : ${holderText(r.holder)}. Lecture chez ${providerName(ctx, result.granted.accountId)}.`
    : null;
  return json({ variant: result.granted.variant, notice } satisfies Connection);
});

connectionRoutes.delete("/:session", (c) => {
  release(c.get("device"), c.req.param("session"));
  return noContent();
});
