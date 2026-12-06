import { describe, it, expect, beforeEach } from "vitest";
import { claim, playingByAccount, release, resetConnections, TTL_MS } from "../connections";

/** One stream at a time per provider account, between the devices of the home. */
const SALON = { id: 1 },
  IPHONE = { id: 2 };
const who = (profile: string, device: string, title = "Dune") => ({ profile, device, title });
const A = 10,
  B = 20;
const v = (variant: string, accountId: number) => ({ variant, accountId });

beforeEach(resetConnections);

describe("connections", () => {
  it("grants the variant wanted on a free account, and keeps it on the next asks", () => {
    expect(claim(SALON, "main-0001", "tmdb:movie:1", [v("a1", A)], who("Hakim", "Salon"), 0)).toEqual({
      granted: v("a1", A),
      redirected: null,
    });
    expect(claim(SALON, "main-0001", "tmdb:movie:1", [v("a1", A)], who("Hakim", "Salon"), 30_000)).toMatchObject({ granted: v("a1", A) });
    expect(playingByAccount(0).get(A)).toEqual(["Hakim regarde « Dune » sur « Salon »"]);
  });

  it("sends another device to the next variant on a free account, saying who holds the first", () => {
    claim(SALON, "main-0001", "live:fr-tf1", [v("a1", A)], who("Hakim", "Salon", "TF1"), 0);
    expect(claim(IPHONE, "main-0002", "tmdb:movie:1", [v("a2", A), v("b2", B)], who("Lina", "iPhone"), 1000)).toEqual({
      granted: v("b2", B),
      redirected: { accountId: A, holder: who("Hakim", "Salon", "TF1") },
    });
  });

  it("is busy when every account of the list is held by another device, naming each holder", () => {
    claim(SALON, "main-0001", "live:fr-tf1", [v("a1", A)], who("Hakim", "Salon", "TF1"), 0);
    claim(IPHONE, "main-0002", "tmdb:movie:1", [v("b2", B)], who("Lina", "iPhone"), 0);
    expect(claim({ id: 3 }, "main-0003", "tmdb:movie:2", [v("a3", A), v("b3", B)], who("Ado", "iPad"), 0)).toEqual({
      busy: [
        { accountId: A, holder: who("Hakim", "Salon", "TF1") },
        { accountId: B, holder: who("Lina", "iPhone") },
      ],
    });
  });

  it("lets a session of the same device give way to the variant wanted, never to a fallback", () => {
    claim(SALON, "vignette-01", "live:fr-m6", [v("a1", A)], who("Hakim", "Salon", "M6"), 0);
    // A fallback on the vignette's account is refused: the big video never lands on it by itself.
    expect(claim(SALON, "main-0001", "live:fr-tf1", [v("b1", B), v("a2", A)], who("Hakim", "Salon", "TF1"), 0)).toMatchObject({
      granted: v("b1", B),
    });
    // Wanted, it is taken: the app closes its vignette, as it did alone.
    expect(claim(SALON, "main-0001", "live:fr-tf1", [v("a2", A)], who("Hakim", "Salon", "TF1"), 0)).toMatchObject({ granted: v("a2", A) });
    expect(playingByAccount(0).get(A)).toEqual(["Hakim regarde « TF1 » sur « Salon »"]);
    expect(playingByAccount(0).has(B)).toBe(false);
  });

  it("frees the account when the player stops, or when it stops asking", () => {
    claim(SALON, "main-0001", "live:fr-tf1", [v("a1", A)], who("Hakim", "Salon", "TF1"), 0);
    release(SALON, "main-0001");
    expect(claim(IPHONE, "main-0002", "tmdb:movie:1", [v("a2", A)], who("Lina", "iPhone"), 0)).toMatchObject({ redirected: null });
    // The iPhone went silent (crash, network): past the TTL, its account is free again.
    expect(claim(SALON, "main-0001", "live:fr-tf1", [v("a1", A)], who("Hakim", "Salon", "TF1"), TTL_MS - 1)).toHaveProperty("busy");
    expect(claim(SALON, "main-0001", "live:fr-tf1", [v("a1", A)], who("Hakim", "Salon", "TF1"), TTL_MS)).toMatchObject({
      granted: v("a1", A),
    });
  });

  it("releases only its own session: another device's same session id holds on", () => {
    claim(SALON, "main-0001", "live:fr-tf1", [v("a1", A)], who("Hakim", "Salon", "TF1"), 0);
    release(IPHONE, "main-0001");
    expect(claim(IPHONE, "main-0001", "tmdb:movie:1", [v("a2", A)], who("Lina", "iPhone"), 0)).toHaveProperty("busy");
  });
});
