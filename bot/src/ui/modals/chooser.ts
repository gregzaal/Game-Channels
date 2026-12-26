import { compareSortKeys, gameSortKey } from '@game-channels/core';
import { CheckboxGroupBuilder, type LabelBuilder, type ModalBuilder } from 'discord.js';
import { z } from 'zod';
import { stringSelect, text } from '../components.js';
import { ids } from '../ids.js';
import { chunk, plainName, span } from '../text.js';
import { databaseId, label, modal, parse, type Parsed, type SubmittedFields } from './shared.js';

export interface ChooserGame {
  id: number;
  name: string;
  week: number;
}

export interface ChooserInput {
  /** Every game with a channel. */
  games: ChooserGame[];
  joinedIds: number[];
  openedAt: number;
}

/** A select holds 25 options and a modal 5 rows, one of which may be a line of text. */
const WITH_TEXT = 100;
const CEILING = 125;
const CHECKBOXES = 10;

/**
 * The joined games a submission may be read as leaving, when they are left unticked. All of
 * them, unless someone is in more than a form can be sure to show. Chosen by ID, so it
 * doesn't move between opening the form and sending it.
 */
export function leavableIds(joinedIds: number[]): number[] {
  return [...joinedIds].sort((a, b) => a - b).slice(0, WITH_TEXT);
}

/** Null when there is no game to choose, since a modal can't be empty. */
export function chooserModal(input: ChooserInput): ModalBuilder | null {
  const { games } = input;
  if (!games.length) return null;
  const joined = new Set(input.joinedIds);
  const id = ids.dir.saveChoice(input.openedAt);
  const title = 'Choose your games';
  const sorted = (list: ChooserGame[]) =>
    list
      .map((g) => ({ g, key: gameSortKey(g.name) }))
      .sort((a, b) => compareSortKeys(a.key, b.key))
      .map((x) => x.g);
  const active = [...games].sort((a, b) => b.week - a.week || a.id - b.id);

  if (games.length <= 5 * CHECKBOXES) {
    const top = active.slice(0, Math.min(10, Math.max(5, Math.ceil(games.length / 2))));
    const rest = sorted(games.filter((g) => !top.includes(g)));
    const group = (index: number, list: ChooserGame[], described: boolean) =>
      new CheckboxGroupBuilder()
        .setCustomId(`g${index}`)
        .setRequired(false)
        .setMinValues(0)
        .setMaxValues(list.length)
        .addOptions(
          list.map((g) => ({
            value: String(g.id),
            label: plainName(g.name),
            ...(described ? { description: `${g.week} played this week` } : {}),
            default: joined.has(g.id),
          })),
        );
    const groups = chunk(rest, CHECKBOXES);
    return modal(id, title, [
      label('Popular this week', group(0, top, true)),
      ...groups.map((c, i) =>
        label(
          groups.length > 1 ? span(c.map((g) => g.name)) : 'Everything else',
          group(i + 1, c, false),
        ),
      ),
    ]);
  }

  // Everything, or the person's own games first and then the most active.
  let shown = games;
  let note: string | undefined = 'Your current games are already selected.';
  if (games.length > CEILING) {
    const keep = new Set(leavableIds(input.joinedIds));
    const own = games.filter((g) => keep.has(g.id));
    const others = active.filter((g) => !keep.has(g.id));
    shown = [...own, ...others].slice(0, WITH_TEXT);
    note = `Your current games are already selected. Use /join for the other ${games.length - shown.length}.`;
  } else if (games.length > WITH_TEXT) {
    note = undefined;
  }
  const rows = note ? 4 : 5;
  const lists = chunk(sorted(shown), Math.ceil(shown.length / rows));
  const labels: LabelBuilder[] = lists.map((list, i) =>
    label(
      `${span(list.map((g) => g.name))} (${list.length})`,
      stringSelect(
        `g${i}`,
        list.map((g) => ({
          value: String(g.id),
          label: plainName(g.name),
          default: joined.has(g.id),
        })),
        { placeholder: 'Nothing selected', min: 0, max: list.length },
      ).setRequired(false),
    ),
  );
  return modal(id, title, note ? [text(note), ...labels] : labels);
}

const chosen = z.object({ selected: z.array(databaseId).max(CEILING) });

export function parseChooser(fields: SubmittedFields): Parsed<{ selected: number[] }> {
  const selected = [...fields]
    .filter(([id]) => /^g\d$/.test(id))
    .flatMap(([, f]) => f.values ?? []);
  return parse(chosen, { selected });
}
