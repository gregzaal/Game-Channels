import { describe, expect, it } from 'vitest';
import {
  crashWorlds,
  AFTER,
  LONG,
  goOn,
  expectHealthy,
  everywhere,
  GUILD,
  type World,
} from './testUtils.js';

const HOUR = 60 * 60_000;
const MINUTE = 60_000;

/** The bot is killed at every call it makes, and started again. The end is always the same. */
describe('stopping anywhere while a role is deleted or taken over', () => {
  const { create, large } = crashWorlds();

  it(
    'while the role of a game is found deleted',
    async () => {
      await everywhere(
        async () => {
          const world = await large();
          const { roleId } = await world.game();
          world.guild.byHand(() => world.guild.deleteRole(roleId!));
          return world;
        },
        (world) => world.advance(MINUTE),
        async (world, at) => {
          await goOn(world);
          await expectHealthy(world, at);
          expect(world.viewers('factorio'), at).toEqual(world.people(7));
        },
        AFTER,
      );
    },
    LONG,
  );

  it(
    "while a person's channel and role are taken over",
    async () => {
      const adopt = async (world: World): Promise<unknown> => {
        const channelId = world.channel('old').id;
        const roleId = [...world.guild.roleInfo].find(([, r]) => r.name === 'Fans')![0];
        return world.act((g) =>
          g.addGame({ guildId: GUILD, catalogueId: 1, name: 'Factorio', channelId, roleId }),
        );
      };
      await everywhere(
        async () => {
          const world = await create();
          const { guild } = world;
          const { id } = guild.byHand(() => guild.createChannel({ kind: 'text', name: 'old' }));
          world.publicChannels.add(id);
          const [fans, others] = [guild.createRole('Fans'), guild.createRole('Others')];
          for (const user of world.people(3)) guild.grantRole(user, fans);
          guild.grantRole(world.person(9), others);
          for (const role of [fans, others]) {
            guild.putOverwrite(id, { id: role, type: 0, allow: 1024n, deny: 0n });
          }
          guild.putOverwrite(id, { id: world.person(5), type: 1, allow: 1024n, deny: 0n });
          world.leaks.length = 0;
          return world;
        },
        adopt,
        async (world, at) => {
          await goOn(world);
          await adopt(world);
          await world.advance(HOUR);
          const game = await world.game();
          expect(game, at).toMatchObject({ state: 'active', accessMode: 'role', roleBy: 'person' });
          expect(world.viewers('old'), at).toEqual([...world.people(3), world.person(5)]);
          expect(game.hiddenFrom?.roles, at).toHaveLength(1);
          expect(world.texts().length, at).toBe(1);
          expect(world.guild.roleInfo.size, at).toBe(2);
          expect(await world.repos.operations.running(GUILD), at).toEqual([]);
        },
        AFTER,
      );
    },
    LONG,
  );
});
