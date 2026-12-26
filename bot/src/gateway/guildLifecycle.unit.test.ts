import { EventEmitter } from 'node:events';
import type { GuildFleetPresenceRepository, GuildRepository } from '@game-channels/core';
import type { Client } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { fakeLogger } from '../runtime/testUtils.js';
import { registerGuildLifecycle } from './guildLifecycle.js';

const guild = (id: string, available = true) => ({
  id,
  available,
  name: `Server ${id}`,
  icon: null,
  ownerId: '9',
  preferredLocale: 'en-GB',
  memberCount: 5,
});

function setup(cached: ReturnType<typeof guild>[] = [], options: { proven?: boolean } = {}) {
  const state = { ready: false };
  const client = Object.assign(new EventEmitter(), {
    isReady: () => state.ready,
    guilds: { cache: new Map(cached.map((g) => [g.id, g])) },
  });
  const guilds = {
    recordIdentity: vi.fn(async () => undefined),
    recordMemberCount: vi.fn(async () => undefined),
    setBotPresence: vi.fn(async () => undefined),
    clearBotRemovedFor: vi.fn(async () => 0),
  };
  const presence = {
    markPresent: vi.fn(async () => undefined),
    markRemoved: vi.fn(async () => undefined),
    markManyPresent: vi.fn(async () => ({ added: 0, removed: 0 })),
    reconcilePresence: vi.fn(async () => ({ added: 0, removed: 0 })),
  };
  const onGuildReady = vi.fn();
  const dispose = registerGuildLifecycle({
    client: client as unknown as Client,
    guilds: guilds as unknown as GuildRepository,
    presence: presence as unknown as GuildFleetPresenceRepository,
    logger: fakeLogger(),
    heldShards: () => ((options.proven ?? true) ? { owned: [0], total: 1 } : null),
    onGuildReady,
  });
  const ready = (): void => {
    state.ready = true;
    client.emit('clientReady');
  };
  return { client, guilds, presence, onGuildReady, dispose, ready };
}

describe('registerGuildLifecycle', () => {
  it('looks at every available server once at the start', async () => {
    const h = setup([guild('1'), guild('2', false), guild('3')]);
    // These arrive during login, and the ready handler covers them.
    h.client.emit('guildAvailable', guild('1'));
    h.client.emit('guildCreate', guild('3'));
    h.ready();
    await vi.waitFor(() => expect(h.onGuildReady).toHaveBeenCalledTimes(2));
    expect(h.onGuildReady.mock.calls).toEqual([
      ['1', 'start'],
      ['3', 'start'],
    ]);
    // An unavailable server is still one the bot is in.
    expect(h.presence.reconcilePresence).toHaveBeenCalledWith(['1', '2', '3'], {
      owned: [0],
      total: 1,
    });
    h.dispose();
  });

  it('looks again at a server that returns, which discord.js never calls a new one', async () => {
    const h = setup();
    h.ready();
    h.client.emit('guildAvailable', guild('1'));
    await vi.waitFor(() => expect(h.onGuildReady).toHaveBeenCalledWith('1', 'available'));
    h.client.emit('guildCreate', guild('2'));
    await vi.waitFor(() => expect(h.onGuildReady).toHaveBeenCalledWith('2', 'joined'));
    expect(h.guilds.setBotPresence).toHaveBeenCalledWith('2', null);
    h.dispose();
  });

  it('never works on a server that is not available', async () => {
    const h = setup();
    h.ready();
    h.client.emit('guildCreate', guild('1', false));
    h.client.emit('guildUpdate', guild('1'), guild('1', false));
    await new Promise((r) => setTimeout(r, 0));
    expect(h.onGuildReady).not.toHaveBeenCalled();
    expect(h.guilds.recordIdentity).not.toHaveBeenCalled();
    h.dispose();
  });

  it('records a removal', async () => {
    const h = setup();
    h.ready();
    h.client.emit('guildDelete', guild('1'));
    await vi.waitFor(() => expect(h.presence.markRemoved).toHaveBeenCalled());
    expect(h.guilds.setBotPresence).toHaveBeenCalledWith('1', expect.any(Date));
    h.dispose();
  });

  it('never decides a server is gone without proof of what it holds', async () => {
    const h = setup([guild('1')], { proven: false });
    h.ready();
    await vi.waitFor(() => expect(h.presence.markManyPresent).toHaveBeenCalled());
    expect(h.presence.reconcilePresence).not.toHaveBeenCalled();
    h.dispose();
  });

  it('still announces a server when the database refuses a write', async () => {
    const h = setup();
    h.guilds.recordIdentity.mockRejectedValue(new Error('down'));
    h.ready();
    h.client.emit('guildCreate', guild('1'));
    await vi.waitFor(() => expect(h.onGuildReady).toHaveBeenCalledWith('1', 'joined'));
    h.dispose();
    expect(h.client.eventNames()).toEqual([]);
  });
});
