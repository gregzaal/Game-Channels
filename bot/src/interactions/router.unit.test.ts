import { DiscordAPIError, MessageFlags, PermissionFlagsBits, type Interaction } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pingFeature } from '../features/ping/index.js';
import { GuildDispatcher } from '../runtime/dispatcher.js';
import { isInteractive } from '../runtime/requestContext.js';
import { fakeLogger } from '../runtime/testUtils.js';
import { customId, parseCustomId } from './customId.js';
import { registerCommands } from './registerCommands.js';
import { InteractionRouter, UserFacingError, type Feature } from './router.js';

const GUILD = '100000000000000001';
type Kind = 'command' | 'button' | 'select' | 'modal';

/** Records what would be sent to Discord, and refuses a second first answer as Discord does. */
function fakeInteraction(kind: Kind, id: string, overrides: Record<string, unknown> = {}) {
  const sent: [string, unknown][] = [];
  const i: Record<string, unknown> = {
    guildId: GUILD,
    locale: 'en-GB',
    commandName: id,
    customId: id,
    deferred: false,
    replied: false,
    memberPermissions: { has: () => false },
    isAutocomplete: () => false,
    isChatInputCommand: () => kind === 'command',
    isMessageComponent: () => kind === 'button' || kind === 'select',
    isModalSubmit: () => kind === 'modal',
    isButton: () => kind === 'button',
    isMenuActionItem: () => false,
    isAnySelectMenu: () => kind === 'select',
    isFromMessage: () => true,
    ...overrides,
  };
  const first = (name: string, flag: 'deferred' | 'replied') => async (payload?: unknown) => {
    if (i.deferred || i.replied) throw new Error('already acknowledged');
    i[flag] = true;
    sent.push([name, payload]);
  };
  Object.assign(i, {
    reply: first('reply', 'replied'),
    update: first('update', 'replied'),
    deferReply: first('deferReply', 'deferred'),
    deferUpdate: first('deferUpdate', 'deferred'),
    editReply: async (p: unknown) => void sent.push(['editReply', p]),
    followUp: async (p: unknown) => void sent.push(['followUp', p]),
  });
  return { interaction: i as unknown as Interaction, sent };
}

function setup(feature: Feature, isAllowed?: (guildId: string) => Promise<boolean>) {
  const dispatcher = new GuildDispatcher({ logger: fakeLogger() });
  const router = new InteractionRouter({
    dispatcher,
    logger: fakeLogger(),
    ...(isAllowed ? { isAllowed } : {}),
  });
  router.register(feature);
  return { router, dispatcher };
}
const contentOf = (sent: [string, unknown][]): string =>
  (sent.at(-1)?.[1] as { content: string }).content;
const command = (name: string): never => ({ name, description: name }) as never;

afterEach(() => void vi.useRealTimers());

describe('custom IDs', () => {
  it('round-trips', () => {
    expect(parseCustomId(customId('games', 'leave', 12, 'x'))).toEqual({
      feature: 'games',
      action: 'leave',
      args: ['12', 'x'],
    });
  });

  it('refuses what Discord or the parser would get wrong', () => {
    expect(() => customId('games', 'leave', 'a:b')).toThrow(/colon/);
    expect(() => customId('games', 'leave', 'x'.repeat(100))).toThrow(/longer/);
    expect(() => customId('Games', 'leave')).toThrow(/Invalid/);
    expect(parseCustomId('other:games:leave')).toBeUndefined();
    expect(parseCustomId('gc:games')).toBeUndefined();
  });
});

describe('InteractionRouter', () => {
  it('answers /ping to the person alone', async () => {
    const { router } = setup(pingFeature({ gatewayPingMs: () => 41.6 }));
    const { interaction, sent } = fakeInteraction('command', 'ping');
    await router.handle(interaction);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.[1]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(contentOf(sent)).toMatch(
      /^Game Channels .+ is running\. Connection to Discord: 42 ms\.$/,
    );
  });

  it.each(['button', 'select', 'modal'] as const)('routes a %s by its custom ID', async (kind) => {
    const run = vi.fn(async () => undefined);
    const { router } = setup({ name: 'games', [`${kind}s`]: { leave: { run } } });
    await router.handle(fakeInteraction(kind, 'gc:games:leave:7').interaction);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ guildId: GUILD, args: ['7'] }));
  });

  it.each(['gc:games:gone', 'gc:nothing:leave', 'something-else', 'gc:games:constructor'])(
    'says a button it does not know is out of date (%s)',
    async (id) => {
      const { router } = setup({ name: 'games', buttons: {} });
      const { interaction, sent } = fakeInteraction('button', id);
      await router.handle(interaction);
      expect(contentOf(sent)).toMatch(/out of date/);
    },
  );

  it('runs in the server queue, marked as interactive', async () => {
    const order: string[] = [];
    const { router, dispatcher } = setup({
      name: 'games',
      buttons: {
        leave: { run: async () => void order.push(`handler interactive=${isInteractive()}`) },
      },
    });
    let release = (): void => undefined;
    const busy = dispatcher.dispatch(GUILD, 'busy', async () => {
      await new Promise<void>((r) => (release = r));
      order.push('busy');
    });
    const handled = router.handle(fakeInteraction('button', 'gc:games:leave').interaction);
    const after = dispatcher.dispatch(GUILD, 'after', async () => {
      order.push(`after interactive=${isInteractive()}`);
    });
    release();
    await Promise.all([busy, handled, after]);
    expect(order).toEqual(['busy', 'handler interactive=true', 'after interactive=false']);
  });

  it('checks permissions before anything runs', async () => {
    const run = vi.fn(async () => undefined);
    const { router } = setup({
      name: 'setup',
      buttons: { save: { run, permissions: PermissionFlagsBits.ManageGuild } },
    });
    const refused = fakeInteraction('button', 'gc:setup:save');
    await router.handle(refused.interaction);
    expect(contentOf(refused.sent)).toMatch(/permission/);
    expect(run).not.toHaveBeenCalled();
    await router.handle(
      fakeInteraction('button', 'gc:setup:save', { memberPermissions: { has: () => true } })
        .interaction,
    );
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('refuses a blocked server and a direct message', async () => {
    const run = vi.fn(async () => undefined);
    const feature = { name: 'games', buttons: { leave: { run } } };
    const { router } = setup(feature, async () => false);
    const blocked = fakeInteraction('button', 'gc:games:leave');
    await router.handle(blocked.interaction);
    expect(contentOf(blocked.sent)).toMatch(/available in this server/);
    const direct = fakeInteraction('button', 'gc:games:leave', { guildId: null });
    await router.handle(direct.interaction);
    expect(contentOf(direct.sent)).toMatch(/in a server/);
    expect(run).not.toHaveBeenCalled();
  });

  it('acknowledges by itself while the queue is busy, and then edits that answer', async () => {
    vi.useFakeTimers();
    const { router, dispatcher } = setup({
      name: 'games',
      commands: [
        {
          definition: command('games'),
          run: async ({ respond }) => respond.reply({ content: 'done' }),
        },
      ],
    });
    void dispatcher.dispatch(GUILD, 'slow', () => new Promise((r) => setTimeout(r, 5_000)));
    const { interaction, sent } = fakeInteraction('command', 'games');
    const handled = router.handle(interaction);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sent).toEqual([['deferReply', { flags: MessageFlags.Ephemeral }]]);
    await vi.advanceTimersByTimeAsync(5_000);
    await handled;
    expect(sent.slice(1)).toEqual([['editReply', { content: 'done' }]]);
  });

  it('does not touch the message a button is on when it acknowledges by itself', async () => {
    vi.useFakeTimers();
    const { router } = setup({
      name: 'games',
      buttons: {
        leave: {
          run: async ({ respond }) => {
            await new Promise((r) => setTimeout(r, 3_000));
            await respond.update({ content: 'new' });
            await respond.reply({ content: 'also' });
          },
        },
      },
    });
    const { interaction, sent } = fakeInteraction('button', 'gc:games:leave');
    const handled = router.handle(interaction);
    await vi.advanceTimersByTimeAsync(4_000);
    await handled;
    expect(sent.map(([name]) => name)).toEqual(['deferUpdate', 'editReply', 'followUp']);
  });

  it('shows a mistake the person can fix, without counting it against the server', async () => {
    const { router, dispatcher } = setup({
      name: 'games',
      buttons: {
        leave: { run: () => Promise.reject(new UserFacingError('Pick a game first.')) },
      },
    });
    for (let n = 0; n < 10; n += 1) {
      const { interaction, sent } = fakeInteraction('button', 'gc:games:leave');
      await router.handle(interaction);
      expect(contentOf(sent)).toBe('Pick a game first.');
    }
    expect(dispatcher.trippedCount()).toBe(0);
  });

  it('hides internal errors, explains Discord ones, and answers while paused', async () => {
    let error: Error = new Error('relation "guilds" does not exist');
    const { router } = setup({
      name: 'games',
      buttons: { leave: { run: () => Promise.reject(error) } },
    });
    const press = async (): Promise<string> => {
      const { interaction, sent } = fakeInteraction('button', 'gc:games:leave');
      await router.handle(interaction);
      return contentOf(sent);
    };
    const internal = await press();
    expect(internal).toMatch(/Something went wrong.*Reference: [0-9a-f]{8}$/);
    expect(internal).not.toContain('relation');
    error = new DiscordAPIError(
      { code: 50013, message: 'Missing Permissions' },
      50013,
      403,
      'PUT',
      'https://discord.test',
      {} as never,
    );
    expect(await press()).toMatch(/missing the permissions/);
    for (let n = 0; n < 3; n += 1) await press();
    expect(await press()).toMatch(/paused/);
  });

  it('refuses two commands with one name', () => {
    const { router } = setup(pingFeature({ gatewayPingMs: () => 0 }));
    expect(() =>
      router.register({ ...pingFeature({ gatewayPingMs: () => 0 }), name: 'other' }),
    ).toThrow(/ping/);
  });
});

describe('registerCommands', () => {
  it('registers to one test server when it is set, and everywhere otherwise', async () => {
    const put = vi.fn(async () => []);
    const base = { rest: { put } as never, clientId: '1', commands: [], logger: fakeLogger() };
    await registerCommands({ ...base, testGuildId: '2' });
    await registerCommands(base);
    expect(put.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
      '/applications/1/guilds/2/commands',
      '/applications/1/commands',
    ]);
  });
});
