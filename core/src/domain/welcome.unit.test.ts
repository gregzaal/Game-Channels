import { describe, expect, it } from 'vitest';
import { DEFAULT_WELCOME_TEXT, MAX_WELCOME_TEXT } from './settings.js';
import { MAX_COMPONENTS_TEXT, renderWelcome, type WelcomeInput } from './welcome.js';

const people = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `1000000000000000${String(i).padStart(4, '0')}`);
const render = (over: Partial<WelcomeInput> = {}) =>
  renderWelcome({
    text: DEFAULT_WELCOME_TEXT,
    gameName: 'Minecraft',
    userIds: ['1'],
    ping: false,
    ...over,
  })!;

describe('renderWelcome', () => {
  it('fills in the default text', () => {
    expect(render()).toEqual({
      content: 'Hey <@1>! Welcome to the **Minecraft** channel!',
      allowedMentions: { parse: [], users: ['1'], roles: [], repliedUser: false },
      silent: true,
    });
  });

  it.each([
    [['1', '2'], '<@1> and <@2>'],
    [['1', '2', '3'], '<@1>, <@2> and <@3>'],
    [['1', '1'], '<@1>'],
  ])('joins %j', (userIds, names) => {
    expect(render({ text: '{user}', userIds }).content).toBe(names);
  });

  it('names at most 10 people, and mentions only those', () => {
    const ten = render({ text: '{user}', userIds: people(10) });
    expect(ten.content).toMatch(/> and <@\d+>$/);
    expect(ten.allowedMentions.users).toHaveLength(10);

    const eleven = render({ text: '{user}', userIds: people(11) });
    expect(eleven.content).toMatch(/> and 1 other$/);

    const sixteen = render({ text: '{user}', userIds: people(16) });
    expect(sixteen.content).toMatch(/> and 6 others$/);
    expect(sixteen.allowedMentions.users).toEqual(people(10));
  });

  it('is silent unless a ping was chosen', () => {
    expect(render({ ping: true }).silent).toBe(false);
    expect(render({ ping: true }).allowedMentions.users).toEqual(['1']);
  });

  it('lets custom text mention nobody else', () => {
    const message = render({ text: '@everyone <@&9> <@8> hi {user}' });
    expect(message.content).toBe('@everyone <@&9> <@8> hi <@1>');
    expect(message.allowedMentions).toEqual({
      parse: [],
      users: ['1'],
      roles: [],
      repliedUser: false,
    });
  });

  it('mentions nobody when the text names nobody', () => {
    expect(render({ text: 'Welcome, <@1>' }).allowedMentions.users).toEqual([]);
  });

  it('escapes the game name and does not expand it', () => {
    expect(render({ text: '**{game}**', gameName: '*{user}*' }).content).toBe('**\\*{user}\\***');
    expect(render({ text: '{game}', gameName: '$& $1' }).content).toBe('$& $1');
  });

  it('accepts placeholders in any case and leaves unknown ones alone', () => {
    expect(render({ text: '{User} {GAME} {channel}' }).content).toBe('<@1> Minecraft {channel}');
  });

  it('is null when everyone has gone', () => {
    expect(renderWelcome({ text: 'x', gameName: 'y', userIds: [], ping: true })).toBeNull();
  });

  describe('length', () => {
    const repeated = '{user}'.repeat(Math.floor(MAX_WELCOME_TEXT / 6));

    it('names fewer people before cutting the text', () => {
      const text = `${'{user} '.repeat(12)}end`;
      const message = render({ text, userIds: people(10) });
      expect(message.content.length).toBeLessThanOrEqual(2000);
      expect(message.content).toMatch(/end$/);
      const named = message.allowedMentions.users;
      expect(named.length).toBeGreaterThan(0);
      expect(named.length).toBeLessThan(10);
      for (const id of named) expect(message.content).toContain(`<@${id}>`);
    });

    it.each([2000, MAX_COMPONENTS_TEXT])('stays within %i for the worst texts', (maxLength) => {
      const gameName = '*'.repeat(100);
      for (const text of [repeated, '{game}'.repeat(83), 'x'.repeat(MAX_WELCOME_TEXT)]) {
        const message = render({ text, gameName, userIds: people(40), maxLength });
        expect(message.content.length).toBeLessThanOrEqual(maxLength);
        expect(message.content.length).toBeGreaterThan(0);
        for (const id of message.allowedMentions.users) expect(message.content).toContain(id);
      }
    });
  });
});
