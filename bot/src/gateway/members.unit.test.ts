import { describe, expect, it } from 'vitest';
import { MemberDirectory } from './members.js';

const G = '100000000000000001';
const ROLE = '300000000000000001';
const member = (id: string, roles: string[] = [], bot?: boolean) => ({
  user: { id, username: 'x', ...(bot === undefined ? {} : { bot }) },
  roles,
});

async function setup(tracked: string[] = [], serves = true) {
  const sent: { d: { user_ids: string[]; nonce: string } }[] = [];
  let roles = tracked;
  const members = new MemberDirectory({
    send: (_guildId, payload) => void sent.push(payload as (typeof sent)[number]),
    loadTrackedRoles: async () => new Map(roles.length ? [[G, roles]] : []),
    serves: () => serves,
    batchMs: 5,
    timeoutMs: 60,
  });
  await members.start();
  const answer = (nth: number, list: unknown[], extra = {}) =>
    members.handle({
      t: 'GUILD_MEMBERS_CHUNK',
      d: {
        guild_id: G,
        nonce: sent[nth]!.d.nonce,
        chunk_index: 0,
        chunk_count: 1,
        members: list,
        ...extra,
      },
    });
  const waitForSend = async (n = 1) => {
    while (sent.length < n) await new Promise((r) => setTimeout(r, 2));
  };
  return { members, sent, answer, waitForSend, setTracked: (r: string[]) => (roles = r) };
}
const create = (...list: unknown[]) => ({ t: 'GUILD_CREATE', d: { id: G, members: list } });

describe('MemberDirectory', () => {
  it('learns bots and people from the server, and keeps roles only where they matter', async () => {
    const open = await setup();
    open.members.handle(create(member('1', [ROLE]), member('2', [], true)));
    expect([open.members.isBot('1'), open.members.isBot('2'), open.members.isBot('3')]).toEqual([
      false,
      true,
      undefined,
    ]);
    expect(open.members.rolesOf(G, '1')).toBeNull();

    const limited = await setup([ROLE]);
    limited.members.handle(create(member('1', [ROLE])));
    expect(limited.members.rolesOf(G, '1')).toEqual([ROLE]);
  });

  it('asks once for people wanted at the same time, and tells the missing from the found', async () => {
    const { members, sent, answer, waitForSend } = await setup([ROLE]);
    const one = members.lookup(G, ['1', '2']);
    const two = members.lookup(G, ['2', '3']);
    await waitForSend();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.d.user_ids).toEqual(['1', '2', '3']);
    answer(0, [member('1', [ROLE]), member('3', [], true)]);
    expect(await one).toEqual(
      new Map([
        ['1', { bot: false, roles: [ROLE] }],
        ['2', null],
      ]),
    );
    expect(await two).toEqual(
      new Map([
        ['2', null],
        ['3', { bot: true, roles: [] }],
      ]),
    );
    expect(members.rolesOf(G, '1')).toEqual([ROLE]);
    expect((await members.lookup(G, ['1'])).get('1')).toEqual({ bot: false, roles: [ROLE] });
    expect(sent).toHaveLength(1);
  });

  it('splits more than 100 people over several requests', async () => {
    const { members, sent, answer, waitForSend } = await setup();
    const all = Array.from({ length: 150 }, (_, i) => String(i + 1));
    const result = members.lookup(G, all);
    await waitForSend(2);
    expect(sent.map((s) => s.d.user_ids.length).sort((a, b) => a - b)).toEqual([50, 100]);
    sent.forEach((s, i) =>
      answer(
        i,
        s.d.user_ids.map((id) => member(id)),
      ),
    );
    expect((await result).size).toBe(150);
  });

  it('throws when Discord does not answer, limits it, or answers with something unreadable', async () => {
    const { members, sent, answer, waitForSend } = await setup();
    await expect(members.lookup(G, ['1'])).rejects.toThrow('did not answer');
    const limited = expect(members.lookup(G, ['1'])).rejects.toThrow('limited');
    await waitForSend(2);
    members.handle({ t: 'RATE_LIMITED', d: { opcode: 8, meta: { nonce: sent[1]!.d.nonce } } });
    await limited;
    const bad = expect(members.lookup(G, ['1'])).rejects.toThrow('Unreadable');
    await waitForSend(3);
    answer(2, [{ user: { id: '1' } }]);
    await bad;
  });

  it('reports role changes, people leaving, and other roles being tracked', async () => {
    const { members, setTracked } = await setup([ROLE]);
    const log: string[] = [];
    members.onRolesChanged((_, user) => log.push(`roles ${user}`));
    members.onLeft((_, user) => log.push(`left ${user}`));
    members.onTrackingChanged(() => log.push('tracking'));
    members.handle(create(member('1')));
    const update = { t: 'GUILD_MEMBER_UPDATE', d: { guild_id: G, ...member('1', [ROLE]) } };
    members.handle(update);
    members.handle(update);
    members.handle({ t: 'GUILD_MEMBER_REMOVE', d: { guild_id: G, user: { id: '1' } } });
    expect(members.rolesOf(G, '1')).toBeNull();
    await members.refresh(G);
    setTracked([]);
    await members.refresh(G);
    expect(log).toEqual(['roles 1', 'left 1', 'tracking']);
  });

  it("leaves a server on another process's shards alone", async () => {
    const { members, setTracked } = await setup([ROLE], false);
    const changed: string[] = [];
    members.onTrackingChanged((guildId) => changed.push(guildId));
    setTracked([]);
    await members.refresh(G);
    setTracked([ROLE]);
    await members.refresh();
    expect(changed).toEqual([]);
  });
});
