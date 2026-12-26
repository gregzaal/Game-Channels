import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { PresenceReader, type PlayingChanges } from './presence.js';

const GUILD = '100000000000000001';
const ANA = '200000000000000001';
const BEN = '200000000000000002';
const BOT = '200000000000000009';

const play = (name: string, application_id?: string) => ({
  type: 0,
  name,
  ...(application_id ? { application_id } : {}),
});
const presence = (userId: string, ...activities: unknown[]) => ({
  user: { id: userId },
  status: 'online',
  activities,
});
const update = (userId: string, ...activities: unknown[]) => ({
  t: 'PRESENCE_UPDATE',
  d: { guild_id: GUILD, ...presence(userId, ...activities) },
});
const guildCreate = (presences: unknown[], extra: object = {}) => ({
  t: 'GUILD_CREATE',
  d: { id: GUILD, members: [], presences, ...extra },
});

function setup() {
  const seen: PlayingChanges[] = [];
  const reader = new PresenceReader();
  reader.onChange((c) => seen.push(c));
  return {
    reader,
    /** Feeds packets, then returns what they caused as "+user game" and "-user game". */
    async feed(...packets: unknown[]): Promise<string[]> {
      seen.length = 0;
      for (const p of packets) reader.handle(p);
      await Promise.resolve();
      return seen.flatMap((c) => [
        ...c.started.map((s) => `+${s.userId} ${s.game.name}`),
        ...c.stopped.map((s) => `-${s.userId} ${s.game.name}`),
      ]);
    },
    seen,
  };
}

describe('PresenceReader', () => {
  it('reports a start and a stop once each', async () => {
    const { feed } = setup();
    expect(await feed(update(ANA, play('Hades', '1')))).toEqual([`+${ANA} Hades`]);
    // Status and details change all the time, and mean nothing here.
    expect(
      await feed(update(ANA, { ...play('Hades', '1'), details: 'Floor 3', state: 'In a run' })),
    ).toEqual([]);
    expect(await feed(update(ANA))).toEqual([`-${ANA} Hades`]);
    expect(await feed(update(ANA))).toEqual([]);
  });

  it('finds a game behind other activities, and ignores those', async () => {
    const { feed } = setup();
    expect(
      await feed(
        update(
          ANA,
          { type: 4, name: 'Custom Status', state: 'private' },
          { type: 2, name: 'Spotify', details: 'private' },
          { type: 1, name: 'Streaming' },
          { type: 5, name: 'Competing' },
          play('Hades'),
        ),
      ),
    ).toEqual([`+${ANA} Hades`]);
  });

  it('follows several games at once, and counts one on two devices once', async () => {
    const { feed } = setup();
    expect(await feed(update(ANA, play('Hades'), play('Hades'), play('Factorio')))).toEqual([
      `+${ANA} Hades`,
      `+${ANA} Factorio`,
    ]);
    expect(await feed(update(ANA, play('Factorio'), play('Celeste')))).toEqual([
      `+${ANA} Celeste`,
      `-${ANA} Hades`,
    ]);
  });

  it('keeps the application ID and the name, and nothing else', async () => {
    const { reader, feed } = setup();
    await feed(update(ANA, { ...play(' Hades ', '42'), details: 'private', party: { id: 'x' } }));
    expect([...reader.playingIn(GUILD)]).toEqual([
      { userId: ANA, game: { applicationId: '42', name: 'Hades' } },
    ]);
  });

  it('reads what it can from a malformed payload', async () => {
    const { reader, feed } = setup();
    expect(
      await feed(
        update(ANA, null, 'x', { type: 0 }, { type: 0, name: '' }, play('Hades', 'not-an-id')),
      ),
    ).toEqual([`+${ANA} Hades`]);
    expect(await feed(null, 7, {}, { t: 'PRESENCE_UPDATE', d: null })).toEqual([]);
    expect(await feed({ t: 'PRESENCE_UPDATE', d: { guild_id: GUILD } })).toEqual([]);
    expect(reader.stats.unreadable).toBe(2);
    expect(
      await feed(
        guildCreate([{ user: {} }, presence(ANA, play('Hades')), presence(BEN, play('Celeste'))]),
      ),
    ).toEqual([`+${BEN} Celeste`]);
  });

  describe('when Discord sends the whole server', () => {
    it('reports everyone already playing, marked as a sync', async () => {
      const { reader, feed, seen } = setup();
      expect(reader.isSynced(GUILD)).toBe(false);
      expect(await feed(guildCreate([presence(ANA, play('Hades')), presence(BEN)]))).toEqual([
        `+${ANA} Hades`,
      ]);
      expect(seen[0]?.source).toBe('sync');
      expect(reader.isSynced(GUILD)).toBe(true);
    });

    it('announces a sync even when nobody is playing', async () => {
      const { feed, seen } = setup();
      await feed(guildCreate([]));
      expect(seen).toEqual([{ guildId: GUILD, source: 'sync', started: [], stopped: [] }]);
    });

    it('reports only what changed while disconnected', async () => {
      const { feed } = setup();
      await feed(guildCreate([presence(ANA, play('Hades')), presence(BEN, play('Celeste'))]));
      expect(await feed(guildCreate([presence(BEN, play('Celeste'), play('Factorio'))]))).toEqual([
        `+${BEN} Factorio`,
        `-${ANA} Hades`,
      ]);
    });

    it('keeps what it knows through an outage, but no longer calls it current', async () => {
      const { reader, feed } = setup();
      await feed(guildCreate([presence(ANA, play('Hades'))]));
      expect(await feed({ t: 'GUILD_DELETE', d: { id: GUILD, unavailable: true } })).toEqual([]);
      expect(reader.isSynced(GUILD)).toBe(false);
      expect(await feed({ t: 'GUILD_CREATE', d: { id: GUILD, unavailable: true } })).toEqual([]);
      expect(await feed(guildCreate([presence(ANA, play('Hades'))]))).toEqual([]);
      expect(reader.isSynced(GUILD)).toBe(true);
    });
  });

  it('forgets a server the bot was removed from', async () => {
    const { reader, feed, seen } = setup();
    await feed(guildCreate([presence(ANA, play('Hades'))]));
    expect(await feed({ t: 'GUILD_DELETE', d: { id: GUILD } })).toEqual([`-${ANA} Hades`]);
    expect(seen[0]?.source).toBe('removed');
    expect(reader.stats.servers).toBe(0);
  });

  it('forgets servers missing from a new session, on its own shard only', async () => {
    const { reader, feed } = setup();
    await feed(guildCreate([presence(ANA, play('Hades'))]));
    const shard = Number((BigInt(GUILD) >> 22n) % 2n);
    const ready = (shardId: number, ...guilds: string[]) => ({
      t: 'READY',
      d: { shard: [shardId, 2], guilds: guilds.map((id) => ({ id, unavailable: true })) },
    });
    expect(await feed(ready(1 - shard))).toEqual([]);
    expect(reader.isSynced(GUILD)).toBe(true);
    expect(await feed(ready(shard, GUILD))).toEqual([]);
    expect(reader.isSynced(GUILD)).toBe(false);
    expect(await feed(ready(shard))).toEqual([`-${ANA} Hades`]);
  });

  it('forgets a member who leaves', async () => {
    const { reader, feed } = setup();
    await feed(update(ANA, play('Hades')));
    expect(
      await feed({ t: 'GUILD_MEMBER_REMOVE', d: { guild_id: GUILD, user: { id: ANA } } }),
    ).toEqual([`-${ANA} Hades`]);
    expect(reader.gamesOf(GUILD, ANA)).toEqual([]);
  });

  it('skips bots it has been told about', async () => {
    const { feed } = setup();
    const members = [{ user: { id: BOT, bot: true } }];
    expect(await feed(guildCreate([presence(BOT, play('/help'))], { members }))).toEqual([]);
    expect(await feed(update(BOT, play('/help')))).toEqual([]);
    const other = '200000000000000010';
    await feed({ t: 'GUILD_MEMBER_ADD', d: { guild_id: GUILD, user: { id: other, bot: true } } });
    expect(await feed(update(other, play('/help')))).toEqual([]);
  });

  it('delivers after the packet has been handled, and survives a listener that throws', async () => {
    const onListenerError = vi.fn();
    const reader = new PresenceReader({ onListenerError });
    const second = vi.fn();
    reader.onChange(() => {
      throw new Error('boom');
    });
    reader.onChange(second);
    const client = new EventEmitter();
    const detach = reader.attach(client);
    client.emit('raw', update(ANA, play('Hades')), 0);
    expect(second).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(second).toHaveBeenCalledTimes(1);
    expect(onListenerError).toHaveBeenCalledTimes(1);
    detach();
    expect(client.listenerCount('raw')).toBe(0);
  });

  /** 50,000 people online, 10,000 of them playing. The payload is made before measuring. */
  it('reads a very large server quickly and keeps little of it', async () => {
    const people = 50_000;
    const id = (n: number): string => String(300000000000000000n + BigInt(n));
    const text = JSON.stringify(
      guildCreate(
        Array.from({ length: people }, (_, n) =>
          presence(
            id(n),
            { type: 4, name: 'Custom Status', state: 'x'.repeat(60) },
            ...(n % 5 === 0 ? [play(`Game ${n % 300}`, String(1000 + (n % 300)))] : []),
          ),
        ),
        { members: Array.from({ length: people }, (_, n) => ({ user: { id: id(n) } })) },
      ),
    );
    const { reader, feed } = setup();
    let packet: unknown = JSON.parse(text);
    const startedAt = performance.now();
    const events = await feed(packet);
    const syncMs = performance.now() - startedAt;
    packet = undefined;
    expect(events).toHaveLength(people / 5);
    expect(reader.stats.playing).toBe(people / 5);
    // About 0.3 s on a desktop. The limit only catches something far worse.
    expect(syncMs).toBeLessThan(5_000);
    const kept = JSON.stringify([...reader.playingIn(GUILD)]).length;
    expect(kept).toBeLessThan(text.length / 5);

    const updatesAt = performance.now();
    for (let n = 0; n < 20_000; n += 1) reader.handle(update(id(n), play('Hades')));
    expect(performance.now() - updatesAt).toBeLessThan(5_000);
  }, 20_000);
});
