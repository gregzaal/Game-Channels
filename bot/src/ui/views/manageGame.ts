import {
  ACCENT,
  MUTED,
  button,
  container,
  menu,
  message,
  row,
  section,
  separator,
  text,
  type InContainer,
  type MessageView,
  type RenderOptions,
} from '../components.js';
import { ids } from '../ids.js';
import { channel, fitList, mdName, plural, role } from '../text.js';

export interface ManageGameInput {
  game: {
    id: number;
    name: string;
    /** The game's channel, or its thread. */
    channelId: string;
    archived: boolean;
    thread?: boolean;
    /** Set while the game has a role. */
    roleId?: string;
    members: number;
    week: number;
    matchNames: string[];
    /** Null or left out where the bot doesn't sort. */
    place?: 'kept' | 'sorted' | null;
    canReopen?: boolean;
  };
  /** Set when this game looks like a launcher for one that already has a channel. */
  launcherOf?: { name: string };
}

export function manageGameView(input: ManageGameInput, options: RenderOptions = {}): MessageView {
  const { game } = input;
  const hint = game.archived ? undefined : input.launcherOf;
  const access = game.roleId
    ? `through the ${role(game.roleId)} role`
    : game.thread
      ? 'added to its private thread'
      : 'each added directly. It gets a role at 90';
  const place = game.place
    ? [
        game.place === 'kept'
          ? section(
              '**Place**\nKept in place by hand.',
              button(ids.mg.sortPlace(game.id), 'Let the bot sort it'),
            )
          : section(
              '**Place**\nSorted by the bot.',
              button(ids.mg.keepPlace(game.id), 'Keep it here'),
            ),
      ]
    : [];

  const children: InContainer[] = [
    text(
      `## ${mdName(game.name)}\n${game.archived ? '📦 Archived' : channel(game.channelId)}\n-# ${plural(game.members, 'member')}, ${game.week} played this week`,
    ),
  ];
  if (hint) {
    children.push(
      separator(),
      section(
        `💡 ${mdName(game.name)} is a launcher for **${mdName(hint.name)}**, which already has a channel.`,
        button(ids.mg.merge(game.id), 'Merge', 'primary'),
      ),
    );
  }
  children.push(
    separator(),
    section(
      `**Names to look for**\n${fitList(game.matchNames.map(mdName), 2500)}`,
      button(ids.mg.edit(game.id), 'Edit'),
    ),
    text(`**Who can see it**\n${plural(game.members, 'player')}, ${access}.`),
    ...place,
    separator(),
    row(
      ...(hint ? [] : [button(ids.mg.merge(game.id), 'Merge')]),
      game.archived
        ? button(ids.mg.restore(game.id), 'Restore')
        : button(ids.mg.archive(game.id), 'Archive'),
      ...menu(
        [
          {
            id: ids.mg.ignore(game.id),
            label: 'Stop tracking',
            description: 'Keeps the channel, but leaves it alone',
          },
          ...(game.canReopen
            ? [
                {
                  id: ids.mg.reopen(game.id),
                  label: 'Make it open again',
                  description: 'As it was before the bot used it',
                },
              ]
            : []),
          { id: ids.mg.delete(game.id), label: 'Delete channel', danger: true },
        ],
        options,
      ),
    ),
  );
  return message([container(ACCENT, ...children)]);
}

/** What replaces the panel once something has been done. */
export function manageDoneView(input: { text: string; undoGameId?: number }): MessageView {
  return message([
    container(
      MUTED,
      text(input.text),
      ...(input.undoGameId === undefined
        ? []
        : [row(button(ids.mg.undo(input.undoGameId), 'Undo'))]),
    ),
  ]);
}

/** Slow work has only started when these are shown, so they are worded to be true then. */
export const manageCopy = {
  merging: (
    into: string,
    moved: number,
    from: string,
    intoName: string,
    old: 'archive' | 'delete',
  ) =>
    `Merging **${mdName(from)}** into ${channel(into)}. ${plural(moved, 'player')} will be added there, and ${mdName(from)} now counts as ${mdName(intoName)}.\n-# ${old === 'archive' ? 'The old channel is being archived with its history.' : 'The old channel is deleted as soon as everyone has moved.'}`,
  noRoom: (into: string, people: number, room: number) =>
    `${plural(people, 'player')} would move to ${channel(into)}, and it has room for ${room} more. Nothing was changed.\n-# A game with a role of its own has no such limit. It gets one by itself while there are roles to spare.`,
  namesGone: (name: string) =>
    `That cannot be undone any more, because the names that **${mdName(name)}** was recognised by belong to another game now. **Restore** in /managegame still brings back its channel.`,
  archiving: (name: string) =>
    `Archiving **${mdName(name)}**. It becomes read-only and moves to Archived games.`,
  restoring: (name: string) => `Restoring **${mdName(name)}**. Its players get it back as it was.`,
  stopped: (name: string) =>
    `**${mdName(name)}** is not managed any more. Its channel stays as it is.`,
  deleting: (channelName: string) => `Deleting **#${mdName(channelName)}** and its messages.`,
};
