import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db, schema } from "@/db";
import { sha256 } from "@/shared";
import { resetDb, closeDb, seedAccount, seedCategories, seedItems, seedTmdb, groupAndFilter } from "@/test/db";
import { runNaming } from "@/catalog";
import { player as api } from "..";
import { resetConnections } from "../connections";

/**
 * `PUT /connections/{session}` over two providers and two devices: the Salon plays Matrix from the preferred one,
 * the iPhone asking for the same is sent to the backup, then told who plays when both are taken.
 */
const call = (token: string, path: string, method: string, body?: unknown) =>
  api.request(path, {
    method,
    headers: { host: "kanstrimi.test", authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
let variants: { id: string; provider: { name: string } }[] = [];

beforeAll(async () => {
  await resetDb();
  resetConnections();
  const backup = await seedAccount({ name: "Backup" });
  await seedTmdb("movie", 603, { title: "Matrix", release_date: "1999-03-31" });
  await seedCategories([
    { kind: "vod", xtreamId: "10", name: "|FR| FILMS" },
    { accountId: backup.id, kind: "vod", xtreamId: "10", name: "|FR| FILMS" },
  ]);
  await seedItems([
    { kind: "vod", upstreamId: "1", name: "|FR| Matrix (1999) 4K", cat: "10", tmdbId: 603, matchStatus: "matched" },
    { accountId: backup.id, kind: "vod", upstreamId: "1", name: "|FR| Matrix (1999) 4K", cat: "10", tmdbId: 603, matchStatus: "matched" },
  ]);
  await runNaming();
  await groupAndFilter();
  for (const [code, name] of [
    ["SALN01", "Salon"],
    ["IPHN02", "iPhone"],
    ["IPAD03", "iPad"],
  ])
    await db.insert(schema.appDevices).values({
      code,
      name,
      status: "approved",
      tokenHash: sha256(`dvc_${code}`).toString("hex"),
      expiresAt: new Date(Date.now() + 86_400_000),
    });
  variants = ((await (await call("dvc_SALN01", "/playback/tmdb:movie:603", "GET")).json()) as { variants: typeof variants }).variants;
});
afterAll(closeDb);

describe("/connections", () => {
  it("grants the variant wanted, sends the next device to a free provider, then says who plays", async () => {
    const [preferred, backup] = variants;
    expect([preferred.provider.name, backup.provider.name]).toEqual(["provider.test", "Backup"]);
    const ids = variants.map((v) => v.id);

    const salon = await call("dvc_SALN01", "/connections/salon-main-1", "PUT", { id: "tmdb:movie:603", variants: ids });
    expect(await salon.json()).toEqual({ variant: preferred.id, notice: null });

    const iphone = await call("dvc_IPHN02", "/connections/iphone-main-1", "PUT", { id: "tmdb:movie:603", variants: ids });
    expect(await iphone.json()).toEqual({
      variant: backup.id,
      notice: "provider.test est pris : Hakim regarde « Matrix » sur « Salon ». Lecture chez Backup.",
    });

    const ipad = await call("dvc_IPAD03", "/connections/ipad-main-01", "PUT", { id: "tmdb:movie:603", variants: ids });
    expect(ipad.status).toBe(409);
    expect(((await ipad.json()) as { error: { code: string } }).error.code).toBe("busy");

    // The Salon stops: its provider is free for the iPad.
    expect((await call("dvc_SALN01", "/connections/salon-main-1", "DELETE")).status).toBe(204);
    const again = await call("dvc_IPAD03", "/connections/ipad-main-01", "PUT", { id: "tmdb:movie:603", variants: ids });
    expect(await again.json()).toEqual({ variant: preferred.id, notice: null });
  });

  it("refuses a malformed session or an unknown variant", async () => {
    expect((await call("dvc_SALN01", "/connections/x", "PUT", { id: "tmdb:movie:603", variants: [variants[0].id] })).status).toBe(400);
    expect((await call("dvc_SALN01", "/connections/salon-main-2", "PUT", { id: "tmdb:movie:603", variants: ["src-izzzz"] })).status).toBe(
      400,
    );
  });
});
