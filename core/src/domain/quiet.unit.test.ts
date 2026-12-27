import { describe, expect, it } from 'vitest';
import { GUILD_GAME_SOURCES } from './gameTypes.js';
import {
  planArchiveDeletion,
  planQuiet,
  proveUnused,
  snowflakeTime,
  type QuietGame,
  type UnusedEvidence,
} from './quiet.js';

const NOW = new Date('2026-12-26T12:00:00.000Z');
const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);
const idAt = (at: Date) => ((BigInt(at.getTime()) - 1_420_070_400_000n) << 22n).toString();
const day = (at: Date) => at.toISOString().slice(0, 10);

const game = (over: Partial<QuietGame> = {}): QuietGame => ({
  guildGameId: 1,
  state: 'active',
  accessMode: 'direct',
  source: 'auto',
  channelId: idAt(daysAgo(400)),
  createdAt: daysAgo(400),
  lastPlayedOn: day(daysAgo(100)),
  lastMessageId: idAt(daysAgo(90)),
  quietSnoozedUntil: null,
  ...over,
});
const plan = (games: QuietGame[], over: Partial<Parameters<typeof planQuiet>[1]> = {}) =>
  planQuiet(games, { quietDays: 60, doneToday: 0, now: NOW, ...over });

describe('snowflakeTime', () => {
  it('reads the example from the Discord docs', () => {
    expect(snowflakeTime('175928847299117063').toISOString()).toBe('2016-04-30T11:18:25.796Z');
  });
});

describe('planQuiet', () => {
  it('takes a game nobody played or posted in', () => {
    expect(plan([game()]).actions).toMatchObject([{ guildGameId: 1, action: 'check_unused' }]);
  });

  it.each([
    ['played recently', { lastPlayedOn: day(daysAgo(59)) }],
    ['posted in recently', { lastMessageId: idAt(daysAgo(59)) }],
    ['created recently', { channelId: idAt(daysAgo(59)), lastMessageId: null }],
    ['imported or taken over recently', { createdAt: daysAgo(59), lastPlayedOn: null }],
    ['brought back by a person', { quietSnoozedUntil: daysAgo(-1) }],
    ['a thread', { accessMode: 'thread' }],
    ['archived already', { state: 'archived' }],
    ['still being created', { state: 'creating' }],
    ['unreadable', { lastMessageId: undefined }],
  ] as [string, Partial<QuietGame>][])('leaves alone one that is %s', (_, over) => {
    expect(plan([game(over)])).toEqual({ actions: [], remaining: 0 });
  });

  it('counts the last day played in full', () => {
    expect(plan([game({ lastPlayedOn: day(daysAgo(60)) })]).actions).toEqual([]);
    expect(plan([game({ lastPlayedOn: day(daysAgo(61)) })]).actions).toHaveLength(1);
  });

  it('works when nothing was ever seen or said', () => {
    expect(plan([game({ lastPlayedOn: null, lastMessageId: null })]).actions).toHaveLength(1);
  });

  it('does nothing when set to never', () => {
    expect(plan([game()], { quietDays: null })).toEqual({ actions: [], remaining: 0 });
  });

  it('picks up a snoozed game when the snooze ends', () => {
    expect(plan([game({ quietSnoozedUntil: NOW })]).actions).toHaveLength(1);
  });

  it.each(GUILD_GAME_SOURCES)('%s channels', (source) => {
    const expected = source === 'import' || source === 'adopted' ? 'archive' : 'check_unused';
    expect(plan([game({ source })]).actions[0]!.action).toBe(expected);
  });

  it('handles 25 a day, the most quiet first, and says how many are left', () => {
    const games = Array.from({ length: 40 }, (_, i) =>
      game({ guildGameId: i, lastPlayedOn: null, lastMessageId: idAt(daysAgo(100 + i)) }),
    );
    const first = plan(games);
    expect(first.actions.map((a) => a.guildGameId)).toEqual(
      Array.from({ length: 25 }, (_, i) => 39 - i),
    );
    expect(first.remaining).toBe(15);
    expect(plan(games, { doneToday: 20 })).toMatchObject({ remaining: 35 });
    expect(plan(games, { doneToday: 25 }).actions).toEqual([]);
    expect(plan(games, { doneToday: 30 }).actions).toEqual([]);
  });
});

describe('proveUnused', () => {
  const evidence = (over: Partial<UnusedEvidence> = {}): UnusedEvidence => ({
    source: 'auto',
    botId: 'bot',
    readOnlyFirst: true,
    lastMessageId: 'm2',
    messages: [
      { id: 'm2', authorId: 'bot' },
      { id: 'm1', authorId: 'bot' },
    ],
    threads: 0,
    ...over,
  });

  it('accepts a channel holding only messages of the bot, or none', () => {
    expect(proveUnused(evidence())).toEqual({ unused: true });
    expect(proveUnused(evidence({ messages: [], lastMessageId: null }))).toEqual({
      unused: true,
    });
  });

  const full = Array.from({ length: 100 }, (_, i) => ({ id: `m${i}`, authorId: 'bot' }));
  it.each([
    ['one human message', { messages: [{ id: 'm2', authorId: 'someone' }] }, 'someone_wrote'],
    ['a deleted human message', { lastMessageId: 'm3' }, 'message_deleted'],
    ['only a deleted message', { messages: [] }, 'message_deleted'],
    ['a thread', { threads: 1 }, 'has_threads'],
    ['100 bot messages or more', { messages: full }, 'too_many_messages'],
    ['a failed read of messages', { messages: null }, 'read_failed'],
    ['a failed read of threads', { threads: null }, 'read_failed'],
    ['a failed read of the channel', { lastMessageId: undefined }, 'read_failed'],
    ['an imported channel', { source: 'import' }, 'not_ours'],
    ['an adopted channel', { source: 'adopted' }, 'not_ours'],
    ['a channel still open while it was read', { readOnlyFirst: false }, 'not_read_only'],
  ] as [string, Partial<UnusedEvidence>, string][])('refuses %s', (_, over, reason) => {
    expect(proveUnused(evidence(over))).toEqual({ unused: false, reason });
  });
});

describe('planArchiveDeletion', () => {
  const archive = { guildGameId: 1, archivedAt: daysAgo(800), noticedAt: null, kept: false };
  const options = { afterDays: 365, setAt: daysAgo(100), now: NOW };

  it('does nothing unless an admin asked for it', () => {
    const noticed = { ...archive, noticedAt: daysAgo(90) };
    expect(planArchiveDeletion([noticed], { ...options, afterDays: null })).toEqual({
      notice: [],
      delete: [],
    });
    expect(planArchiveDeletion([noticed], { ...options, setAt: null }).delete).toEqual([]);
  });

  it('gives notice first, and deletes 30 days after it', () => {
    expect(planArchiveDeletion([archive], options)).toEqual({ notice: [1], delete: [] });
    const at = (days: number) => ({ ...archive, noticedAt: daysAgo(days) });
    expect(planArchiveDeletion([at(29)], options)).toEqual({ notice: [], delete: [] });
    expect(planArchiveDeletion([at(30)], options)).toEqual({ notice: [], delete: [1] });
  });

  it('announces an archive 30 days before its time', () => {
    const at = (days: number) => ({ ...archive, archivedAt: daysAgo(days) });
    expect(planArchiveDeletion([at(334)], options).notice).toEqual([]);
    expect(planArchiveDeletion([at(335)], options).notice).toEqual([1]);
  });

  it('keeps what an admin kept', () => {
    const kept = { ...archive, noticedAt: daysAgo(60), kept: true };
    expect(planArchiveDeletion([kept], options)).toEqual({ notice: [], delete: [] });
  });

  it('deletes nothing in the first 30 days, and starts over when the setting changes', () => {
    const old = { ...archive, noticedAt: daysAgo(60) };
    const changed = { ...options, setAt: daysAgo(10) };
    expect(planArchiveDeletion([old], changed)).toEqual({ notice: [1], delete: [] });
    const again = { ...archive, noticedAt: daysAgo(9) };
    expect(planArchiveDeletion([again], changed)).toEqual({ notice: [], delete: [] });
  });
});
