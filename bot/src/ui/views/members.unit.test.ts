import { MessageFlags } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { COUNTS, HOSTILE, checkMessage, list, longName, snowflake } from '../testUtils.js';
import {
  chosenView,
  howJoined,
  introView,
  joinedView,
  leaveAskView,
  myGamesView,
  notTrackedView,
  welcomeView,
} from './members.js';

const game = { id: 1, name: HOSTILE, channelId: snowflake(1) };
const now = new Date('2026-12-26T12:00:00Z');

function safe(view: Parameters<typeof checkMessage>[0]) {
  const json = JSON.stringify(checkMessage(view));
  expect(json).not.toContain('@everyone');
  expect(json).not.toContain('<@1>');
}

describe('member views', () => {
  it('render each join result, the introduction and the leave question', () => {
    for (const thread of [false, true]) {
      for (const result of ['joined', 'already', 'left'] as const) {
        safe(joinedView({ game: { ...game, thread }, result }));
      }
      safe(introView({ game: { ...game, thread, name: HOSTILE }, text: '# {game}\nHi {user}' }));
      safe(leaveAskView({ game: { ...game, thread }, directoryChannelId: snowflake(2) }));
      const text = '{game}'.repeat(166);
      checkMessage(introView({ game: { id: 1, name: longName(1), thread }, text }));
    }
  });

  it('offers other games, leaving and no tracking under the introduction', () => {
    const input = { game: { id: 1, name: 'Factorio' }, text: '# {game}\n**{game}** {x}' };
    const json = JSON.stringify(checkMessage(introView(input)));
    const plain = JSON.stringify(checkMessage(introView(input, { plain: true })));
    const order = /"Other games".*"Leave channel".*"Don't track me"/;
    expect(plain).toMatch(order);
    // Only the first is a button of its own.
    expect(json.match(/"type":2,/g)).toHaveLength(1);
    expect(plain.match(/"type":2,/g)).toHaveLength(3);
    expect(json).toContain('# Factorio\\n**Factorio** {x}');
    expect(json).toMatch(order);
    checkMessage(notTrackedView());
  });

  it.each(COUNTS)('render my games and a choice at %i games', (n) => {
    checkMessage(chosenView({ addedChannelIds: list(n, snowflake), leftNames: list(n, longName) }));
    checkMessage(
      myGamesView({
        games: list(n, (i) => ({ id: i + 1, channelId: snowflake(i), source: 'auto', since: now })),
        left: list(n, (i) => ({ id: i + 1, name: longName(i) })),
        autoAdd: n % 2 === 0,
        privacyUrl: 'https://example.com/privacy',
        now,
      }),
    );
  });

  it('says how someone joined', () => {
    const at = (iso: string, source: 'auto' | 'self') =>
      howJoined({ source, since: new Date(iso) }, now);
    expect(at('2026-12-26T01:00:00Z', 'self')).toBe('You joined today');
    expect(at('2026-12-12T01:00:00Z', 'auto')).toBe('Added 2 weeks ago when you played it');
    expect(at('2026-10-02T00:00:00Z', 'self')).toBe('You joined in October');
    expect(at('2025-06-02T00:00:00Z', 'auto')).toBe('Added in June 2025 when you played it');
  });

  it.each(COUNTS.slice(1))('welcomes %i people, pinging only those named', (n) => {
    const userIds = list(n, snowflake);
    const view = welcomeView({
      game,
      userIds,
      text: '{user} '.repeat(60).slice(0, 500),
      ping: false,
    });
    checkMessage(view);
    expect(view.allowedMentions.users).toEqual(userIds.slice(0, 10));
    expect(view.flags & MessageFlags.SuppressNotifications).toBeTruthy();
  });

  it('keeps custom text and game names from pinging anyone else', () => {
    const view = welcomeView({
      game,
      userIds: [snowflake(5)],
      text: '@everyone <@&1> {user} {game}',
      ping: true,
    });
    checkMessage(view);
    expect(view.allowedMentions).toEqual({ parse: [], users: [snowflake(5)] });
    expect(view.flags & MessageFlags.SuppressNotifications).toBe(0);
  });
});
