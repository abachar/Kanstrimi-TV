import type { Profile } from "@/db";
import type { VisibilityChoice } from "@/catalog";
import { Icon } from "../icons";

/** A variant for one profile: what the admin chose by hand, and whether the profile keeps it today. */
export type ProfileVisibility = { profile: Pick<Profile, "id" | "name">; choice: VisibilityChoice; kept: boolean };

const CHOICES: [VisibilityChoice, string][] = [
  ["auto", "Auto"],
  ["visible", "Visible"],
  ["hidden", "Masquée"],
];

/** A profile's side of a variant, in a few words; `judged` false: the filters have not seen the variant yet. */
export const visibilityText = (s: ProfileVisibility, judged: boolean) =>
  s.choice === "visible"
    ? "visible, à la main"
    : s.choice === "hidden"
      ? "masquée, à la main"
      : !judged
        ? "pas encore jugée"
        : s.kept
          ? "gardée par son filtre"
          : "écartée par son filtre";

/** Every profile's side of a variant, in a sentence: « Hakim : visible, à la main · Inès : écartée par son filtre ». */
export const visibilitySentence = (states: ProfileVisibility[], judged: boolean) =>
  states.map((s) => `${s.profile.name} : ${visibilityText(s, judged)}`).join(" · ");

/**
 * The visibility of a variant on its content's page, profile by profile: « Auto » leaves it to the
 * profile's filter, « Visible » shows it whatever the filter says, « Masquée » hides it from that profile.
 * The last line sets every profile at once. A choice judges the content again, then the page reloads.
 * The button says where it stands: by the filters, by hand, or outranked by a category hidden; its eye
 * is open when one profile at least is served. A native popover: no script.
 */
export function VisibilityMenu({
  id,
  filtered,
  catHidden = false,
  states,
}: {
  id: number;
  /** Kept by no profile (true), or not judged yet (null). */
  filtered: boolean | null;
  catHidden?: boolean;
  states: ProfileVisibility[];
}) {
  const judged = filtered !== null;
  const byHand = states.some((s) => s.choice !== "auto");
  const served = filtered === false && !catHidden;
  const label = catHidden ? "Catégorie" : byHand ? "À la main" : !judged ? "À juger" : "Filtres";
  const title = catHidden ? "Sa catégorie est masquée à la main." : visibilitySentence(states, judged);
  const Choices = ({ profile, current }: { profile: number | "all"; current?: VisibilityChoice }) => (
    <div class="flex gap-1">
      {CHOICES.map(([choice, text]) => (
        <button
          class="btn flex-1"
          data-size="sm"
          data-variant={choice === current ? "secondary" : "outline"}
          aria-pressed={choice === current ? "true" : "false"}
          hx-post={`/admin/catalog/item/${id}/visibility`}
          hx-vals={JSON.stringify({ profile: String(profile), choice })}
          hx-swap="none"
        >
          {text}
        </button>
      ))}
    </div>
  );
  return (
    <details class="relative" id={`vis-item-${id}`}>
      <summary class="btn list-none" data-variant="ghost" data-size="sm" title={title}>
        <Icon name={served ? "eye" : "eye-off"} cls="size-4" />
        <span class={served ? "" : "text-muted-foreground"}>{label}</span>
      </summary>
      <div class="absolute end-0 top-full z-20 mt-1 flex w-80 flex-col gap-3 rounded-lg border bg-background p-3 shadow-lg">
        {states.map((s) => (
          <div class="flex flex-col gap-1.5">
            <div class="text-sm">
              <span class="font-medium">{s.profile.name}</span>
              <span class="text-muted-foreground"> · {visibilityText(s, judged)}</span>
            </div>
            <Choices profile={s.profile.id} current={s.choice} />
          </div>
        ))}
        {states.length > 1 && (
          <div class="flex flex-col gap-1.5 border-t pt-3">
            <div class="text-sm font-medium">Tous les profils</div>
            <Choices profile="all" />
          </div>
        )}
        <p class="text-xs text-muted-foreground">
          Auto : le filtre du profil décide. Visible ou Masquée : ce choix passe avant son filtre.
        </p>
      </div>
    </details>
  );
}
