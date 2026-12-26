import { describe, expect, it } from 'vitest';
import { checkMessage, list, longName, snowflake } from '../testUtils.js';
import {
  addedView,
  askView,
  noGameView,
  people,
  readyView,
  requestCopy,
  requestView,
} from './requests.js';

const until = new Date(1_800_000_000_500);
const game = { id: 1, channelId: snowflake(1) };

describe('asking for a channel', () => {
  it('fits, and never pings, for every answer', () => {
    const name = longName(1);
    for (const view of [
      ...(['sent', 'archived'] as const).map((kind) => askView({ kind, name, left: 0 })),
      ...(['joined', 'again', 'making', 'never', 'full', 'off', 'pick'] as const).map((kind) =>
        askView({ kind, name }),
      ),
      ...(['exists', 'in'] as const).map((kind) => askView({ kind, name, game })),
      ...(['later', 'wait', 'limit'] as const).map((kind) => askView({ kind, name, until })),
      noGameView(name, true),
      addedView(game, false),
      requestView({ updateId: 1, name, week: 0, asked: list(50, snowflake), archived: true }),
    ]) {
      checkMessage(view);
      expect(view.allowedMentions).toEqual({ parse: [] });
    }
    // Rounded up, so that it is never too early when it says so.
    expect(JSON.stringify(askView({ kind: 'limit', name, until }))).toContain('<t:1800000001:R>');
  });

  it('counts what is left', () => {
    const said = (left: number) => JSON.stringify(askView({ kind: 'sent', name: 'X', left }));
    expect(said(2)).toContain('2 more requests for now');
    expect(said(1)).toContain('1 more request for now');
    expect(said(0)).toContain('That was your last request for now');
  });

  it('names five people, and counts the others', () => {
    expect(people(['1'])).toBe('<@1>');
    expect(people(['1', '2'])).toBe('<@1> and <@2>');
    expect(people(list(6, String))).toMatch(/<@4> and 1 other$/);
    expect(people(list(9, String))).toMatch(/<@4> and 4 others$/);
  });

  it('pings those who asked, a hundred at most, and nobody through the name', () => {
    const asked = list(120, snowflake);
    const view = readyView('@everyone', asked);
    checkMessage(view);
    expect(view.allowedMentions).toMatchObject({ users: asked.slice(0, 100) });
    expect(view.allowedMentions).not.toMatchObject({ parse: ['everyone'] });
    expect(JSON.stringify(view)).toContain('and 20 others');
  });

  it('says how long the wait is', () => {
    const one = [{ userId: '1', days: 14 }];
    expect(requestCopy.later('X', '9', one, 4)).toBe(
      '**X** skipped by <@9>. Nobody can ask for it for a day, and <@1> not for 14 days. It still gets a channel if 4 people play it in a week.',
    );
    expect(requestCopy.later('X', '9', [...one, { userId: '2', days: 7 }], null)).toMatch(
      /those who asked not for at least 7 days\.$/,
    );
    expect(requestCopy.ready('5', false, '9', 1)).toContain('1 person who asked was added.');
    expect(requestCopy.ready('5', true, null, 3)).toBe(
      '**<#5> restored**. Everyone who asked was added.',
    );
  });
});
