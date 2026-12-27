import { DISCORD_LIMITS } from '@game-channels/core';
import type { OldServer } from './legacy.js';
import { QUIET_DAYS, type AccessCheck, type ImportPlan, type Unseen } from './plan.js';

/** What was done with a server, or would be. */
export type Outcome =
  | 'would_import'
  | 'imported'
  /** Someone uses the new bot there already. */
  | 'has_games'
  /** The bot can't see channels it would take over. */
  | 'refused'
  | 'would_refuse';

const n = (count: number, one: string, many = `${one}s`): string =>
  `${count} ${count === 1 ? one : many}`;

const HEADINGS: Record<Outcome, string> = {
  would_import: 'Dry run. Nothing was changed.',
  imported: 'Imported.',
  has_games:
    'Not imported. The new bot already has games in this server, and they stay as they are.',
  refused: 'Not imported. See "To solve first" below.',
  would_refuse: 'Dry run. Nothing was changed. See "To solve first" below before importing.',
};

const title = (name: string, guildId: string): string => {
  const text = `${name} (${guildId})`;
  return `${text}\n${'='.repeat(text.length)}`;
};

/** A heading with lines under it, or nothing. */
const section = (heading: string, lines: readonly string[]): string[] =>
  lines.length === 0 ? [] : ['', heading, ...lines.map((line) => `  - ${line}`)];

/** One line for a list of names, or none. */
const listed = (names: readonly string[], say: string): string[] =>
  names.length === 0 ? [] : [`${say} (${names.length}): ${names.join(', ')}`];

/** Whether the bot can do without Administrator, and which channels stand in the way. */
export function accessLines(
  { administrator, missing, shutOut }: AccessCheck,
  total: number,
): string[] {
  const has = `The bot ${administrator ? 'has' : 'does not have'} Administrator here.`;
  if (shutOut.length === 0) {
    return [
      `${has} ${n(total, 'game channel')} looked at, and every channel has an entry that lets the bot in. ${administrator ? 'Administrator can be taken away.' : 'It is not needed.'}`,
      ...listed(
        missing,
        administrator ? "Give the bot's role these first" : "The bot's role lacks permissions",
      ),
    ];
  }
  const without = `${n(shutOut.length, 'channel')} without an entry that lets the bot in`;
  return administrator
    ? [`${has} Keep it for now: ${without}.`]
    : [`${has} It needs it: ${without}, so the bot cannot see them.`];
}

export function serverReport(
  old: OldServer,
  serverName: string,
  { server, found }: ImportPlan,
  outcome: Outcome,
  /** Whether the bot will start with `lifecycle.hold` on. */
  hold: boolean,
): string {
  const later = hold ? 'when the hold is over' : 'once the bot runs';
  const { games, settings } = server;
  const byRole = games.filter((g) => g.roleId !== null).length;
  const joined = games.reduce((sum, g) => sum + g.joined.length, 0);
  const left = games.reduce((sum, g) => sum + g.left.length, 0);
  const extra = games.reduce((sum, g) => sum + Math.max(0, g.names.length - 1), 0);
  const { access, category } = found;

  const unseen = (why: Unseen) => found.unseen.filter((u) => u.why === why).map((u) => u.name);
  const urgent = found.unseen.length > 0;
  const own = new Set(games.map((g) => `#${g.channel.name}`));
  const shutOut = {
    games: access.shutOut.filter((c) => own.has(c)),
    others: access.shutOut.filter((c) => !own.has(c)),
  };
  const lines = [title(serverName, old.guildId), HEADINGS[outcome]];
  if (urgent) {
    lines.push(
      ...section('To solve first', [
        `The bot ${access.administrator ? 'has' : 'does not have'} Administrator here.`,
        ...listed(unseen('hidden'), 'Discord hides these from the bot'),
        ...listed(unseen('unclear'), 'Discord gave no clear answer about these. Try again later'),
        'They may well be there, so they do not count as deleted. Give the bot Administrator, as the old one had, and run this again. Take it away only when this report says so',
        'To import the server without them, add --leave-out-unseen',
      ]),
    );
  }
  lines.push(
    ...section('What becomes what', [
      `${n(found.oldEntries, 'game')} in the file: ${games.length} imported, ${found.notImported.length} not`,
      `${n(byRole, 'game')} with a role, ${n(games.length - byRole, 'game')} without`,
      `${n(joined, 'membership')} of ${n(found.people, 'person', 'people')}, read from who has the roles`,
      ...(old.games.some((g) => g.left.length > 0)
        ? [
            `${left} of those who left are kept out. The other ${found.leftElsewhere} have the role again or are not in the server`,
          ]
        : []),
      ...(extra > 0 ? [`${n(extra, 'more name')} that lead to these games`] : []),
      ...(server.neverSuggest.length > 0
        ? [`${n(server.neverSuggest.length, 'game')} from the blacklist, which never get a channel`]
        : []),
      settings.enabled
        ? 'Making channels and adding people is on'
        : 'The old bot was switched off here, so the new one starts paused',
      thresholdLine(old.threshold, settings.threshold ?? old.threshold),
      server.directoryChannelId
        ? 'The channel with the list of games becomes the channel where people pick games. The old message stays, and can be deleted by hand once the old bot is not needed any more. Messages there are not deleted after a day any more'
        : 'No channel to pick games in was found, so the bot makes #pick-your-games',
      settings.updatesChannelId
        ? 'The channel where the old bot reported becomes the updates channel'
        : 'There is no updates channel. Choose one in /setup to see reports and problems',
      'Nothing is posted in the channels that exist. Only new channels get a message at the top',
      hold
        ? 'The hold is on. Until it is over, the bot only lets people in and out and makes channels for new games. To end it, set lifecycle.hold to false in the table runtime_flags and restart the bot'
        : 'The hold is off, so the bot begins to delete roles of small games as soon as it runs. To check everything first, add --hold',
    ]),
  );

  lines.push(
    ...section(
      'Not imported',
      found.notImported.map(({ name, why }) => `${name}: ${why}`),
    ),
    ...section('Look at these', [
      ...(urgent ? [] : accessLines(access, games.length)),
      ...(shutOut.games.length === games.length
        ? []
        : listed(shutOut.games, 'Game channels without an entry that lets the bot in')),
      ...(shutOut.games.length > 0
        ? [`The bot gives itself an entry on the game channels ${later}`]
        : []),
      ...listed(
        shutOut.others,
        'The bot does not do that for these. Allow it View Channel by hand, and Send Messages in a channel',
      ),
      ...found.similar.map(
        ([a, b]) => `${a} and ${b} look like the same game. Merge them with /managegame if so`,
      ),
      ...found.taken.map(
        ({ name, game, leadsTo }) =>
          `${name === game ? name : `${name}, a name of ${game},`} is the same game as ${leadsTo} and leads there. Merge the two with /managegame, or the other channel gets nobody new`,
      ),
      ...listed(found.apps, 'Known as apps and not games. Nobody is added to these by playing'),
      ...listed(found.open, `Everyone can see these channels now. They become private ${later}`),
      ...listed(found.roleBlind, `The role does not open the channel now. It will ${later}`),
      ...listed(
        found.roleGone,
        'The role is gone, so only people with an entry of their own are in',
      ),
      ...listed(
        found.botsWithRole,
        'Other bots get into these through the role, and lose that when it is deleted. Allow them in the channel by hand',
      ),
      ...listed(found.looseRoles, 'Roles of games that were not imported. Nothing uses them'),
      ...(found.gone.includes('category') ? ["The old bot's category is gone"] : []),
      ...(found.gone.includes('directory')
        ? ['The channel with the list of games is gone, or is a game channel']
        : []),
      ...(found.gone.includes('updates')
        ? ['The channel where the old bot reported is gone, or is not a text channel']
        : []),
      ...(found.updatesRefused
        ? ['The bot cannot post in the channel where the old bot reported, so it is not used']
        : []),
      ...(found.requiredRole
        ? [
            `Commands were limited to the role ${found.requiredRole}. Set this again in the server's Integrations settings`,
          ]
        : []),
      ...(old.aliases.length > found.usedAliases
        ? [
            `${n(old.aliases.length - found.usedAliases, 'alias', 'aliases')} for games that are not in the file. The old bot never used aliases`,
          ]
        : []),
      ...listed(old.unknown, 'Settings in the file that mean nothing to the new bot'),
    ]),
    ...section('Room in the server', [
      `${found.freeRoles} of ${DISCORD_LIMITS.roles} roles are free. ${n(found.rolesReturned, 'role')} of small games ${found.rolesReturned === 1 ? 'is' : 'are'} deleted ${later}, which leaves ${found.freeRoles + found.rolesReturned} free`,
      ...listed(found.rolesNeeded, 'Games large enough to keep their role'),
      ...listed(
        found.rolesKept,
        'The role is not one the old bot made, or it has more permissions, so it is kept and never deleted',
      ),
      ...listed(
        found.rolesShared,
        'Other channels use the role too, so the game stops using it and the role stays',
      ),
      ...(category
        ? [
            `${category.name} holds ${category.channels} of ${DISCORD_LIMITS.channelsPerCategory} channels${category.channels >= DISCORD_LIMITS.channelsPerCategory ? `. It is full${hold ? '. New games wait until the hold is over, and the first one splits it' : ', and the first new game splits it'}` : ''}`,
            category.isSorted
              ? 'The channels in it are in alphabetical order now'
              : `The channels in it are not in alphabetical order now. The bot sorts them by name when a channel is added${hold ? ' after the hold' : ''}`,
          ]
        : ['New games go into a new category']),
      ...listed(
        found.placedByPerson,
        "Outside the old bot's category, so the bot never moves them",
      ),
    ]),
    ...section(
      `Nobody wrote in these for ${QUIET_DAYS} days or more (${found.quiet.length})`,
      found.quiet.length === 0
        ? []
        : [
            `Nothing happens to them now. The old bot did not record who played what, so the bot counts from the import. It archives a channel once nobody has played the game or written there for ${QUIET_DAYS} days. Switch that off in /setup to keep them all`,
            ...found.quiet.map(({ name, days }) => `${name}: ${n(days, 'day')}`),
          ],
    ),
  );
  for (const { setting, text } of old.texts) {
    lines.push(
      '',
      `The old text "${setting}", to paste into ${setting === 'subcommunity_announcement' ? '/setup as the channel message' : '/welcome-message'}. The welcome message starts off.`,
      '--------',
      newPlaceholders(text),
      '--------',
    );
  }
  return lines.join('\n');
}

/** For a server that was imported before. Tells whether the bot still needs Administrator. */
export function importedReport(
  guildId: string,
  serverName: string,
  importedAt: string,
  access: AccessCheck,
  games: readonly { roleId: string | null }[],
): string {
  const withRole = games.filter((g) => g.roleId !== null).length;
  return [
    title(serverName, guildId),
    `Imported on ${importedAt.slice(0, 10)}. Nothing was changed now.`,
    ...section('Administrator', [
      ...accessLines(access, games.length),
      ...listed(access.shutOut, 'No entry that lets the bot in'),
    ]),
    ...section('Roles', [
      `${withRole} of ${n(games.length, 'game')} ${withRole === 1 ? 'gives' : 'give'} access through a role`,
    ]),
  ].join('\n');
}

/** For a file that came to nothing. */
export function failedReport(name: string, why: string): string {
  return `${title('Not imported', name)}\n${why}`;
}

function thresholdLine(before: number, after: number): string {
  const changed =
    before === after ? `stays ${after}` : `was ${before} and becomes ${after}, the nearest allowed`;
  return `The number of players a game needs ${changed}. It used to count people playing at the same time and now counts different people within 7 days, so channels appear more easily`;
}

/** The old placeholders, as the new bot writes them. */
function newPlaceholders(text: string): string {
  return text
    .replaceAll('#USER#', '{user}')
    .replaceAll('#GNAME#', '{game}')
    .replaceAll('##game_name##', '{game}');
}
