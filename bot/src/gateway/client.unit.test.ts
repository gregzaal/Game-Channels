import { GatewayIntentBits, Partials, type Guild } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { buildGatewayClient } from './client.js';

describe('buildGatewayClient', () => {
  const client = buildGatewayClient({ totalShards: 1, shardIds: [0] });

  it('asks for servers, members and presences, and nothing else', () => {
    expect(client.options.intents.bitfield).toBe(
      GatewayIntentBits.Guilds | GatewayIntentBits.GuildMembers | GatewayIntentBits.GuildPresences,
    );
  });

  /** With this partial, discord.js would build and cache a user for every presence update. */
  it('does not enable Partials.User', () => {
    expect(client.options.partials).not.toContain(Partials.User);
  });

  it('warns on every invalid REST request', () => {
    expect(client.options.rest?.invalidRequestWarningInterval).toBe(1);
  });

  it('pings nobody unless a message names them', () => {
    expect(client.options.allowedMentions).toEqual({ parse: [] });
  });

  it('sends REST requests through the function it is given', async () => {
    const makeRequest = vi.fn(async () => new Response('[]', { status: 200 }) as never);
    const wired = buildGatewayClient({ totalShards: 1, shardIds: [0], makeRequest });
    wired.rest.setToken('test');
    await wired.rest.get('/users/@me/guilds');
    expect(makeRequest).toHaveBeenCalledTimes(1);
  });

  it('caches a server’s channels and roles, but only the bot’s own member', () => {
    const c = buildGatewayClient({ totalShards: 1, shardIds: [0] });
    (c as { user: unknown }).user = { id: '1' };
    const member = (id: string) => ({
      user: { id, username: id, discriminator: '0' },
      roles: [],
      flags: 0,
    });
    const guild = (c.guilds as unknown as { _add: (d: unknown) => Guild })._add({
      id: '10',
      name: 'Test',
      channels: [{ id: '20', type: 0, name: 'general', permission_overwrites: [] }],
      roles: [{ id: '10', name: '@everyone', permissions: '0' }],
      members: [member('1'), member('2'), member('3')],
      presences: [{ user: { id: '2' }, status: 'online', activities: [] }],
    });
    expect(guild.channels.cache.size).toBe(1);
    expect(guild.roles.cache.size).toBe(1);
    expect([...guild.members.cache.keys()]).toEqual(['1']);
    expect(guild.presences.cache.size).toBe(0);
    expect([...c.users.cache.keys()]).toEqual(['1']);
  });
});
