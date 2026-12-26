import { describe, expect, it } from 'vitest';
import type { FakeChannel } from '../../../../core/src/test/fakeGuild.js';
import { crashWorlds, expectHealthy, GUILD, SMALL, type World } from './testUtils.js';

const HOUR = 3_600_000;

describe('merging games', () => {
  const { withPlayers } = crashWorlds();

  const merge = (w: World, from: number, into: number, old: 'archive' | 'delete' = 'archive') =>
    w.act((g) => g.merge(GUILD, from, into, old));
  const undo = (w: World, id: number) => w.act((g) => g.undoManage(GUILD, id));
  const namesOf = async (w: World, id: number) =>
    (await w.repos.games.matchesOf(GUILD, id)).map((m) => m.name);
  const later = async (w: World): Promise<void> => {
    await w.advance(HOUR);
    await w.daily();
  };
  /** Discord refuses every change of one channel. */
  const refusing = (world: World, channel: FakeChannel, failure: object): (() => void) => {
    const saved = ['editChannel', 'putOverwrite'].map((name) => {
      const discord = world.discord as unknown as Record<string, (...a: unknown[]) => unknown>;
      const real = discord[name]!.bind(discord);
      discord[name] = (guildId, id, ...rest) =>
        id === channel.id ? Promise.resolve({ ok: false, failure }) : real(guildId, id, ...rest);
      return () => (discord[name] = real);
    });
    return () => saved.forEach((put) => put());
  };

  it('does nothing when not everyone fits, and says how many do', async () => {
    // Two roles would be needed, and one is allowed.
    const world = await withPlayers([5, 5], SMALL);
    const before = world.viewers('factorio');
    const [direct] = [world.channel('rust').overwrites.size];
    world.flags = { ...SMALL, ...Object.fromEntries([[Object.keys(SMALL)[3]!, direct + 3]]) };
    world.flags[Object.keys(SMALL)[2]!] = 6;
    await world.advance(HOUR);
    const result = await merge(world, 1, 2, 'delete');
    expect(result).toMatchObject({ result: 'no_room', people: 5, room: 3 });
    await later(world);
    expect(world.viewers('factorio')).toEqual(before);
    expect(world.viewers('rust')).toHaveLength(5);
    expect(await namesOf(world, 1)).toEqual(['Factorio']);
  });

  it('keeps the old channel when the other fills up meanwhile, and says who is left', async () => {
    const world = await withPlayers([4, 4]);
    const cards = await world.updatesChannel();
    const people = world.viewers('factorio');
    refusing(world, world.channel('rust'), { kind: 'limit', limit: 'overwrites' });
    expect((await merge(world, 1, 2, 'delete')).result).toBe('merged');
    await world.advance(HOUR);
    expect((await world.game(1)).state).toBe('archived');
    expect(world.viewers('factorio')).toEqual(people);
    const note = cards().find((c) => c.includes('could not move there'));
    for (const p of people) expect(note).toContain(`<@${p}>`);
  });

  it('deletes the old channel once everyone is in the other', async () => {
    const world = await withPlayers([4, 4]);
    const people = world.viewers('factorio');
    const { id } = world.channel('factorio');
    await merge(world, 1, 2, 'delete');
    await later(world);
    expect(world.guild.channels.has(id)).toBe(false);
    expect(world.viewers('rust')).toEqual(expect.arrayContaining(people));
    await expectHealthy(world, 'deleted');
  });

  it('undoes a merge whose other game was merged on', async () => {
    const world = await withPlayers([4, 4, 4]);
    const people = world.viewers('factorio');
    const others = [...world.viewers('rust'), ...world.viewers('celeste')].sort();
    await merge(world, 1, 2);
    await world.advance(HOUR);
    await merge(world, 2, 3);
    await world.advance(HOUR);
    expect(world.viewers('celeste')).toHaveLength(12);
    expect((await undo(world, 1)).result).toBe('undone');
    await later(world);
    expect(await namesOf(world, 1)).toEqual(['Factorio']);
    expect(world.viewers('factorio')).toEqual(people);
    expect(world.viewers('celeste')).toEqual(others);
    // And the other one as well, without the people who are out again.
    expect((await undo(world, 2)).result).toBe('undone');
    await later(world);
    expect(await namesOf(world, 2)).toEqual(['Rust']);
    expect(world.viewers('rust')).toHaveLength(4);
    expect(world.viewers('celeste')).toHaveLength(4);
    await expectHealthy(world, 'chain');
  });

  it('does not take the only name of another game for that', async () => {
    const world = await withPlayers([4, 4]);
    await merge(world, 1, 2);
    await world.advance(HOUR);
    // An admin says that this game is what people call Factorio.
    const edit = { name: 'Rust', matchNames: ['Factorio'], channelId: null };
    expect(await world.act((g) => g.editGame(GUILD, 2, edit))).toBe('ok');
    expect(await undo(world, 1)).toMatchObject({ result: 'too_late', why: 'names_gone' });
    await later(world);
    expect((await world.game(1)).state).toBe('archived');
    expect(await namesOf(world, 2)).toEqual(['Factorio']);
  });

  it('recognises a merged game again after it was restored', async () => {
    const world = await withPlayers([4, 4]);
    await merge(world, 1, 2);
    await world.advance(HOUR);
    expect((await world.act((g) => g.restore(GUILD, 1))).result).toBe('done');
    await later(world);
    expect((await world.game(1)).state).toBe('active');
    expect(await namesOf(world, 1)).toEqual(['Factorio']);
    // Nobody is taken out of anything by that.
    expect(world.viewers('rust')).toHaveLength(8);
    const late = world.person(50);
    await world.plays([late]);
    await world.games.settled();
    expect(world.viewers('factorio')).toContain(late);
    expect(world.viewers('rust')).not.toContain(late);
    await expectHealthy(world, 'restored');
  });

  it('can be undone when Discord refused to archive the old channel', async () => {
    const world = await withPlayers([4, 4]);
    const people = world.viewers('factorio');
    const allow = refusing(world, world.channel('factorio'), { kind: 'forbidden' });
    await merge(world, 1, 2);
    await world.advance(HOUR);
    expect((await world.game(1)).state).toBe('active');
    allow();
    expect((await undo(world, 1)).result).toBe('undone');
    await later(world);
    expect(await namesOf(world, 1)).toEqual(['Factorio']);
    expect(world.viewers('factorio')).toEqual(people);
    expect(world.viewers('rust')).toHaveLength(4);
    await expectHealthy(world, 'refused');
  });

  it('forgets the people of an undone merge while the other game is being archived', async () => {
    const world = await withPlayers([4, 4]);
    await merge(world, 1, 2);
    await world.advance(HOUR);
    await world.act((g) => g.archive(GUILD, 2));
    await undo(world, 1);
    await later(world);
    for (const p of world.people(4)) expect(await world.state(p, 2)).toBeUndefined();
  });

  it('spares whoever pressed Join on the other game since, also one who had joined before', async () => {
    const world = await withPlayers([4, 4]);
    const [seen, chose, idle] = world.people(3) as [string, string, string];
    // Their own choice before the merge says nothing about the other game.
    for (const p of [chose, idle]) await world.join(p, 1);
    await merge(world, 1, 2);
    await world.advance(HOUR);
    for (const p of [seen, chose]) expect((await world.join(p, 2)).result).toBe('already');
    await undo(world, 1);
    await later(world);
    expect(world.viewers('rust')).toEqual(expect.arrayContaining([seen, chose]));
    expect(world.viewers('rust')).not.toContain(idle);
  });

  it.each<[string, (w: World) => Promise<unknown>[]]>([
    ['merge both ways', (w) => [merge(w, 1, 2), merge(w, 2, 1)]],
    ['merge and delete the other', (w) => [merge(w, 1, 2), w.act((g) => g.deleteGame(GUILD, 2))]],
    ['delete and merge the same', (w) => [w.act((g) => g.deleteGame(GUILD, 1)), merge(w, 1, 2)]],
    ['merge with deleting, and undo', (w) => [merge(w, 1, 2, 'delete'), undo(w, 1)]],
    [
      'merge with deleting, and archive',
      (w) => [merge(w, 1, 2, 'delete'), w.act((g) => g.archive(GUILD, 1))],
    ],
    [
      'merge with deleting, and delete the other',
      (w) => [merge(w, 1, 2, 'delete'), w.act((g) => g.deleteGame(GUILD, 2))],
    ],
    ['two undos of a merge', (w) => [merge(w, 1, 2), undo(w, 1), undo(w, 1)]],
    ['two merges of one game', (w) => [merge(w, 1, 2), merge(w, 1, 3)]],
    [
      'archive, restore and undo',
      (w) => [w.act((g) => g.archive(GUILD, 1)), w.act((g) => g.restore(GUILD, 1)), undo(w, 1)],
    ],
    ['two deletes', (w) => [1, 1].map((id) => w.act((g) => g.deleteGame(GUILD, id)))],
  ])('ends well when two admins %s at once', async (name, go) => {
    const world = await withPlayers([7, 4, 4], SMALL);
    await Promise.all(go(world));
    await later(world);
    expect(world.leaks).toEqual([]);
    await expectHealthy(world, name);
  });

  it('survives being switched off and on in the middle', async () => {
    const world = await withPlayers([7, 4], SMALL);
    world.flags = {};
    // Flags are kept for a few seconds.
    await world.advance(10_000);
    expect((await merge(world, 1, 2)).result).toBe('merged');
    await world.settings.change(GUILD, { enabled: false });
    await world.advance(HOUR);
    await world.settings.change(GUILD, { enabled: true });
    await later(world);
    expect(world.viewers('rust')).toHaveLength(11);
    await expectHealthy(world, 'switched');
  });
});
