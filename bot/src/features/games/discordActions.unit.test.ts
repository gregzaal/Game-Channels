import {
  Client,
  DiscordAPIError,
  PermissionFlagsBits,
  RateLimitError,
  REST,
  RESTEvents,
} from 'discord.js';
import { describe, expect, it } from 'vitest';
import type { MessageView } from '../../ui/components.js';
import { introView, welcomeView } from '../../ui/views/members.js';
import { INVITE_PERMISSIONS } from '../../discord/permissions.js';
import {
  failureOf,
  findLost,
  isWritten,
  missingEssentials,
  RestDiscordActions,
  type ChannelInfo,
} from './discordActions.js';

const refusal = (code: number, status: number, errors?: unknown): DiscordAPIError =>
  new DiscordAPIError(
    { code, message: 'x', ...(errors ? { errors } : {}) } as never,
    code,
    status,
    'PATCH',
    'https://discord.test',
    {},
  );

describe('failureOf', () => {
  it.each([
    [10003, 404, { kind: 'missing' }],
    [50001, 403, { kind: 'forbidden' }],
    [50013, 403, { kind: 'forbidden' }],
    [30013, 400, { kind: 'limit', limit: 'channels' }],
    [30060, 400, { kind: 'limit', limit: 'overwrites' }],
    [10009, 404, { kind: 'unknown_member' }],
  ])('reads %i', (code, status, failure) => {
    expect(failureOf(refusal(code, status))).toEqual(failure);
  });

  it('tells a full category from a full server and from a mistake', () => {
    const errors = {
      parent_id: { _errors: [{ code: 'CHANNEL_PARENT_MAX_CHANNELS', message: '' }] },
    };
    expect(failureOf(refusal(50035, 400, errors))).toEqual({ kind: 'limit', limit: 'category' });
    expect(failureOf(refusal(50035, 400))).toBeUndefined();
  });

  it('leaves outages and other errors to be thrown', () => {
    expect(failureOf(refusal(0, 503))).toBeUndefined();
    expect(failureOf(new Error('socket'))).toBeUndefined();
  });
});

describe('isWritten', () => {
  const person = { type: 0, author: { bot: false }, flags: 0 };
  it.each([
    ['a message', {}, true],
    ['a reply', { type: 19 }, true],
    ['a message with a silent flag', { flags: 1 << 12 }, true],
    ['a bot', { author: { bot: true } }, false],
    ['a webhook', { webhook_id: '1' }, false],
    ['a followed channel', { flags: 1 << 1 }, false],
    ['a forward', { message_reference: { type: 1 } }, false],
    ['the answer to a command', { type: 20 }, false],
    ['someone joining', { type: 7 }, false],
    ['a pin', { type: 6 }, false],
  ])('looks at %s', (_, change, expected) => {
    expect(isWritten({ ...person, ...change } as never)).toBe(expected);
  });
});

describe('findLost', () => {
  const at = (date: string, n = 0n): string =>
    (((BigInt(Date.parse(date)) - 1_420_070_400_000n) << 22n) + n).toString();
  const own = { id: '2', type: 1, allow: 1024n, deny: 0n } as const;
  const channel = (over: Partial<ChannelInfo>): ChannelInfo => ({
    id: at('2026-01-02'),
    kind: 'text',
    name: 'rust',
    parentId: null,
    position: 0,
    overwrites: [own],
    hidden: false,
    lastMessageId: null,
    ...over,
  });
  const find = (channels: ChannelInfo[], taken: string[] = []) =>
    findLost(channels, {
      name: 'rust',
      createdAfter: new Date('2026-01-01'),
      overwrites: [own],
      taken: new Set(taken),
    });

  it('finds the channel an interrupted create made', () => {
    expect(find([channel({ name: 'other' }), channel({})])).toMatchObject({ name: 'rust' });
  });

  it("never takes a channel that is older, someone else's, or used already", () => {
    expect(find([channel({ id: at('2025-12-01') })])).toBeUndefined();
    expect(find([channel({ overwrites: [] })])).toBeUndefined();
    expect(find([channel({ kind: 'category' })])).toBeUndefined();
    expect(find([channel({})], [at('2026-01-02')])).toBeUndefined();
  });
});

describe('missingEssentials', () => {
  it('names what is needed, and not what only threads and archives need', () => {
    expect(missingEssentials(INVITE_PERMISSIONS)).toEqual([]);
    expect(missingEssentials(INVITE_PERMISSIONS & ~PermissionFlagsBits.ManageThreads)).toEqual([]);
    expect(missingEssentials(INVITE_PERMISSIONS & ~PermissionFlagsBits.ManageRoles)).toEqual([
      'Manage Roles',
    ]);
    expect(missingEssentials(PermissionFlagsBits.Administrator)).toEqual([]);
  });
});

describe('RestDiscordActions', () => {
  it("lets whoever listens to the client's connection hear every refused request", async () => {
    let requests = 0;
    const rest = new REST({
      invalidRequestWarningInterval: 1,
      makeRequest: () => {
        requests += 1;
        const body = JSON.stringify({ code: 50013, message: 'Missing Permissions' });
        const headers = { 'content-type': 'application/json' };
        return Promise.resolve(new Response(body, { status: 403, headers }) as never);
      },
    });
    const heard: string[] = [];
    rest.on(RESTEvents.InvalidRequestWarning, () => heard.push('refused'));
    rest.on(RESTEvents.Response, () => heard.push('answered'));
    const discord = new RestDiscordActions({ rest, token: 'x' } as unknown as Client);
    const refused = { ok: false, failure: { kind: 'forbidden' } };
    // One of each kind of connection: reading, creating and renaming.
    expect(await discord.getChannel('1', '2')).toEqual(refused);
    expect(await discord.createRole('1', 'x', 'y')).toEqual(refused);
    expect(await discord.editChannel('1', '2', { name: 'x' }, 'y')).toEqual(refused);
    expect(requests).toBe(3);
    expect(heard.filter((x) => x === 'refused')).toHaveLength(3);
    expect(heard.filter((x) => x === 'answered')).toHaveLength(3);
  });

  it('finds the message at the top of a busy channel, and never takes a welcome for it', async () => {
    const asked: (string | null)[] = [];
    let first: unknown[] = [];
    const says = (id: string, view: MessageView, author = '7') => ({
      id,
      author: { id: author },
      components: view.components.map((c) => c.toJSON()),
    });
    const game = { id: 5, name: 'Rust' };
    const welcome = welcomeView({ game, userIds: ['1'], text: 'Hey {user}', ping: false });
    const newest = Array.from({ length: 50 }, (_, i) => says(String(900 - i), welcome));
    const rest = new REST({
      makeRequest: (url) => {
        const after = new URL(url).searchParams.get('after');
        asked.push(after);
        const body = JSON.stringify(after === null ? newest : first);
        const headers = { 'content-type': 'application/json' };
        return Promise.resolve(new Response(body, { status: 200, headers }) as never);
      },
    });
    const client = { rest, token: 'x', user: { id: '7' } } as unknown as Client;
    const discord = new RestDiscordActions(client);
    const intro = introView({ game, players: 1, text: '{game}' });
    first = [says('12', welcome), says('11', intro, '8'), says('10', intro)];
    expect(await discord.findIntroduction('1', '2', 5)).toEqual({
      ok: true,
      value: { messageId: '10' },
    });
    expect(asked).toEqual([null, '0']);
    first = [says('12', welcome)];
    expect(await discord.findIntroduction('1', '2', 5)).toEqual({ ok: true, value: null });
  });

  it('knows how long a used up limit lasts, for the server it belongs to', async () => {
    let remaining = 1;
    const rest = new REST({
      makeRequest: () => {
        const headers = {
          'x-ratelimit-limit': '10',
          'x-ratelimit-remaining': String(remaining--),
          'x-ratelimit-reset-after': '8.5',
          'x-ratelimit-bucket': 'abc',
        };
        return Promise.resolve(new Response(null, { status: 204, headers }) as never);
      },
    });
    const discord = new RestDiscordActions({ rest, token: 'x' } as unknown as Client);
    const entry = { id: '5', type: 1, allow: 1024n, deny: 0n } as const;
    await discord.putOverwrite('1', '2', entry, 'x');
    expect(discord.cooldownMs('1')).toBe(0);
    await discord.deleteOverwrite('1', '2', '5', 'x');
    expect(discord.cooldownMs('1')).toBeGreaterThan(8000);
    expect(discord.cooldownMs('1')).toBeLessThanOrEqual(8500);
    expect(discord.cooldownMs('9')).toBe(0);
  });

  it.each([
    // As Discord answered on 2026-12-26, after 250 new roles in two days.
    ['a used up limit', { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '172486' }],
    ['a limit of its own', { 'x-ratelimit-remaining': '4', 'x-ratelimit-reset-after': '5' }],
  ])('does not wait two days for %s', async (_, limits) => {
    let requests = 0;
    const rest = new REST({
      makeRequest: () => {
        requests += 1;
        const headers = {
          'content-type': 'application/json',
          'retry-after': '172486',
          'x-ratelimit-limit': '250',
          'x-ratelimit-bucket': 'abc',
          ...limits,
        };
        const body = JSON.stringify({ message: 'You are being rate limited.', retry_after: 376 });
        return Promise.resolve(new Response(body, { status: 429, headers }) as never);
      },
    });
    const discord = new RestDiscordActions({ rest, token: 'x' } as unknown as Client);
    const noRoom = { ok: false, failure: { kind: 'limit', limit: 'roles' } };
    expect(await discord.createRole('1', 'x', 'y')).toEqual(noRoom);
    await expect(discord.getChannel('1', '2')).rejects.toBeInstanceOf(RateLimitError);
    await expect(discord.editChannel('1', '2', { name: 'x' }, 'y')).rejects.toBeInstanceOf(
      RateLimitError,
    );
    expect(requests).toBe(3);
  });

  it('sees that a role made after its own is below it, in the same place', () => {
    const client = new Client({ intents: [] });
    client.user = { id: '7' } as never;
    const role = (id: string, position: number) => ({ id, name: id, position, permissions: '0' });
    const guilds = client.guilds as unknown as { _add(data: object): unknown };
    // As Discord sends a server where the bot made a role. Its own is 20.
    guilds._add({
      id: '1',
      channels: [],
      roles: [role('1', 0), role('10', 1), role('20', 1), role('30', 1), role('40', 2)],
      members: [{ user: { id: '7', username: 'x' }, roles: ['20'] }],
    });
    const discord = new RestDiscordActions(client);
    const above = ['1', '10', '20', '30', '40'].map((id) => discord.isRoleAbove('1', id));
    expect(above).toEqual([false, true, true, false, true]);
    expect(discord.isRoleAbove('1', '50')).toBeNull();
    expect(discord.isRoleAbove('2', '10')).toBeNull();
  });
});
