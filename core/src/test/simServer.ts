import {
  freeRoleSlots,
  hasRoomForMember,
  joinCalls,
  leaveCalls,
  planCreateAccess,
  planDemotion,
  planPromotion,
  planRoleBudget,
  type AccessStep,
  type MemberCall,
  type RoleBudget,
  type RoleBudgetGame,
} from '../domain/access.js';
import { planArchive, planRestoreAccess } from '../domain/archive.js';
import { decideHome, nextThreadToMove } from '../domain/capacity.js';
import {
  ARCHIVE_CATEGORY_NAME,
  GAMES_CATEGORY_NAME,
  planEmptyCategories,
  planPlacement,
  type CategoryState,
  type CategoryStep,
  type PlacedGame,
} from '../domain/categories.js';
import type { AccessMode, PlacedBy } from '../domain/gameTypes.js';
import type { Limits } from '../domain/limits.js';
import { channelSlug, gameSortKey } from '../domain/names.js';
import {
  OVERWRITE_MEMBER,
  PERMISSIONS,
  planOverwrites,
  type Overwrite,
  type OverwriteChange,
} from '../domain/overwrites.js';
import type { FakeGuild } from './fakeGuild.js';

export interface SimGame {
  id: number;
  name: string;
  sortKey: string;
  state: 'active' | 'archived' | 'gone';
  mode: AccessMode;
  channelId: string | null;
  threadId: string | null;
  roleId: string | null;
  placedBy: PlacedBy;
  members: Set<string>;
  saved: Overwrite[] | null;
}

type CategoryKind = 'games' | 'archive';
interface SimCategory {
  kind: CategoryKind;
  ordinal: number;
  discordId: string;
  rangeStart: string | null;
  managed: boolean;
}

/**
 * Drives the planners against a {@link FakeGuild}, one request at a time.
 *
 * A stand-in for the lifecycle engine: it has no database, no queue and no retries, and
 * decides nothing itself. Its state is what the engine keeps in Postgres.
 */
export class SimServer {
  readonly games = new Map<number, SimGame>();
  readonly categories: SimCategory[] = [];
  /** Runs between any two steps of an access change, to let people come and go. */
  betweenSteps: (game: SimGame) => void = () => {};
  /** People turned away because a game was full. */
  turnedAway = 0;
  private nextGameId = 1;

  constructor(
    readonly guild: FakeGuild,
    readonly limits: Limits,
  ) {}

  // -- Games ---------------------------------------------------------------

  createGame(name: string, eligible: readonly string[]): SimGame {
    const id = this.nextGameId++;
    const game: SimGame = {
      id,
      name,
      sortKey: gameSortKey(name),
      state: 'active',
      mode: 'direct',
      channelId: null,
      threadId: null,
      roleId: null,
      placedBy: 'bot',
      members: new Set(),
      saved: null,
    };
    const placement = this.place('games', game);
    const home = decideHome({
      channels: this.guild.channels.size,
      needed: 1 + placement.newCategories,
      canUseThreads: true,
      hasDirectory: true,
      limits: this.limits,
    });
    this.games.set(id, game);
    if (home.home === 'thread') {
      game.mode = 'thread';
      game.threadId = this.guild.createThread().id;
      for (const userId of eligible) this.join(game, userId);
      return game;
    }
    if (home.home === 'blocked') throw new Error(home.reason);
    this.openChannel(game, eligible, placement);
    return game;
  }

  private openChannel(
    game: SimGame,
    eligible: readonly string[],
    placement: ReturnType<typeof planPlacement>,
  ): void {
    this.runCategorySteps('games', placement.steps);
    const access = planCreateAccess(eligible, this.roleSlots(), this.limits);
    this.turnedAway += access.left.length;
    game.mode = access.mode;
    const { writes } = this.overwritePlan([], { show: access.members });
    const [first, ...rest] = writes;
    if (first?.kind !== 'replace_all') throw new Error('a new channel must start with its list');
    const channel = this.guild.createChannel({
      kind: 'text',
      name: channelSlug(game.name, game.id),
      parentId: this.categoryId('games', placement.ordinal),
      overwrites: first.overwrites,
    });
    game.channelId = channel.id;
    this.guild.write(channel.id, rest);
    game.members = new Set(access.members);
    if (access.mode === 'promoting') {
      game.members = new Set(eligible);
      this.promote(game);
    }
  }

  /** Below 475 channels, thread games move into channels, busiest first. */
  moveThreads(): void {
    for (;;) {
      const threads = [...this.games.values()].filter(
        (g) => g.state === 'active' && g.mode === 'thread',
      );
      const next = nextThreadToMove(
        this.guild.channels.size,
        threads.map((g) => ({
          guildGameId: g.id,
          members: g.members.size,
          players: g.members.size,
        })),
        this.limits,
      );
      if (!next) return;
      const game = this.games.get(next.guildGameId)!;
      this.openChannel(game, [...game.members], this.place('games', game));
      this.guild.threads.get(game.threadId!)!.archived = true;
    }
  }

  archive(game: SimGame): void {
    const others = this.otherEntries(game);
    for (const step of planArchive(
      {
        accessMode: game.mode,
        placedBy: game.placedBy,
        members: game.members.size,
        otherEntries: others,
      },
      this.limits,
    )) {
      if (step.kind === 'demote') this.demote(game);
      else if (step.kind === 'save') game.saved = this.guild.overwritesOf(game.channelId!);
      else {
        const { writes } = this.overwritePlan(
          this.guild.overwritesOf(game.channelId!),
          step.change,
        );
        const placement = this.place('archive', game);
        if (step.move) this.runCategorySteps('archive', placement.steps);
        const parentId = step.move ? this.categoryId('archive', placement.ordinal) : undefined;
        this.closeOrOpen(game, writes, parentId);
      }
    }
    game.state = 'archived';
    this.tidyCategories();
  }

  restore(game: SimGame): void {
    const change = planRestoreAccess({
      saved: game.saved ? { by: 'quiet', categoryId: null, overwrites: game.saved } : null,
      members: [...game.members],
      ownEntries: this.ownEntries(game),
      roleId: game.roleId,
    });
    const { writes } = this.overwritePlan(this.guild.overwritesOf(game.channelId!), change);
    const placement = this.place('games', game);
    this.runCategorySteps('games', placement.steps);
    this.closeOrOpen(game, writes, this.categoryId('games', placement.ordinal));
    game.state = 'active';
    this.tidyCategories();
  }

  private closeOrOpen(
    game: SimGame,
    writes: ReturnType<SimServer['overwritePlan']>['writes'],
    parentId: string | undefined,
  ): void {
    const [only] = writes;
    if (writes.length === 1 && only?.kind === 'replace_all') {
      this.guild.editChannel(game.channelId!, {
        overwrites: only.overwrites,
        ...(parentId ? { parentId } : {}),
      });
      return;
    }
    this.guild.write(game.channelId!, writes);
    if (parentId) this.guild.editChannel(game.channelId!, { parentId });
  }

  /** Removes an unused channel, as the quiet rule does. */
  remove(game: SimGame): void {
    this.guild.deleteChannel(game.channelId!);
    game.channelId = null;
    game.state = 'gone';
    this.tidyCategories();
  }

  // -- People --------------------------------------------------------------

  join(game: SimGame, userId: string, by: 'auto' | 'person' = 'auto'): boolean {
    if (game.members.has(userId)) return true;
    const usesEntries = game.mode === 'direct' || game.mode === 'demoting';
    if (
      usesEntries &&
      !hasRoomForMember(this.guild.channel(game.channelId!).overwrites.size, by, this.limits)
    ) {
      this.turnedAway++;
      return false;
    }
    // Intent first, as the engine records `joining` before the call.
    game.members.add(userId);
    this.runCalls(game, joinCalls(game.mode, userId, game.roleId));
    return true;
  }

  leave(game: SimGame, userId: string): void {
    game.members.delete(userId);
    const own = game.channelId !== null && this.ownEntries(game).has(userId);
    this.runCalls(game, leaveCalls(game.mode, userId, game.roleId, own));
  }

  private runCalls(game: SimGame, calls: readonly MemberCall[]): void {
    for (const call of calls) {
      switch (call.kind) {
        case 'show_on_channel':
          this.edit(game, { show: [call.userId] });
          break;
        case 'hide_on_channel':
          this.edit(game, { hide: [call.userId] });
          break;
        case 'grant_role':
          this.guild.grantRole(call.userId, call.roleId);
          break;
        case 'revoke_role':
          this.guild.revokeRole(call.userId, call.roleId);
          break;
        case 'add_to_thread':
          this.guild.addToThread(game.threadId!, call.userId);
          break;
        case 'remove_from_thread':
          this.guild.threads.get(game.threadId!)!.members.delete(call.userId);
          break;
      }
    }
  }

  // -- Roles ---------------------------------------------------------------

  budget(): RoleBudget {
    return planRoleBudget(this.budgetGames(), this.guild.roles.size, this.limits);
  }

  /** Makes role changes until none is wanted. Returns what was done. */
  settleRoles(): string[] {
    const done: string[] = [];
    for (;;) {
      const { next } = this.budget();
      if (!next) return done;
      if (done.length > 300) throw new Error('role changes never settle');
      const game = this.games.get(next.guildGameId)!;
      if (next.kind === 'promote') this.promote(game);
      else this.demote(game);
      done.push(`${next.kind}:${next.reason}`);
    }
  }

  private roleSlots(): number {
    return freeRoleSlots(this.guild.roles.size, this.budgetGames(), this.limits);
  }

  private budgetGames(): RoleBudgetGame[] {
    return [...this.games.values()]
      .filter((g) => g.state === 'active' && g.channelId !== null)
      .map((g) => ({
        guildGameId: g.id,
        mode: g.mode,
        hasRole: g.roleId !== null,
        members: g.members.size,
        otherEntries: this.otherEntries(g),
      }));
  }

  promote(game: SimGame, stopAfter = Infinity): void {
    this.runAccess(game, stopAfter, () =>
      planPromotion({
        mode: game.mode,
        roleId: game.roleId,
        roleOnChannel: this.roleOnChannel(game),
        members: [...game.members],
        granted: game.roleId ? this.guild.holders(game.roleId) : new Set(),
        refused: new Set(),
        ownEntries: this.ownEntries(game),
      }),
    );
  }

  demote(game: SimGame, stopAfter = Infinity): void {
    let holdersRecorded = false;
    this.runAccess(game, stopAfter, (last) => {
      if (last?.kind === 'record_role_holders') holdersRecorded = true;
      const plan = planDemotion(
        {
          mode: game.mode,
          roleId: game.roleId,
          holdersRecorded,
          roleOnChannel: this.roleOnChannel(game),
          members: [...game.members],
          ownEntries: this.ownEntries(game),
          otherEntries: this.otherEntries(game),
        },
        this.limits,
      );
      if (!plan.ok) throw new Error(plan.reason);
      return plan.steps;
    });
  }

  /** Does the first step, then plans again, until nothing is left or it is stopped. */
  private runAccess(
    game: SimGame,
    stopAfter: number,
    plan: (last: AccessStep | null) => AccessStep[],
  ): void {
    let last: AccessStep | null = null;
    for (let i = 0; i < stopAfter; i++) {
      const step: AccessStep | undefined = plan(last)[0];
      if (!step) return;
      this.runAccessStep(game, step);
      this.betweenSteps(game);
      last = step;
    }
  }

  private runAccessStep(game: SimGame, step: AccessStep): void {
    switch (step.kind) {
      case 'set_mode':
        game.mode = step.mode;
        break;
      case 'create_role':
        game.roleId = this.guild.createRole();
        break;
      case 'edit_channel':
        this.edit(game, step.change);
        break;
      case 'grant_role':
        this.guild.grantRole(step.userId, game.roleId!);
        break;
      case 'record_role_holders':
        for (const id of this.guild.holders(step.roleId)) game.members.add(id);
        break;
      case 'delete_role':
        this.guild.deleteRole(step.roleId);
        game.roleId = null;
        break;
    }
  }

  // -- Overwrites ----------------------------------------------------------

  edit(game: SimGame, change: OverwriteChange): void {
    const id = game.channelId!;
    this.guild.write(id, this.overwritePlan(this.guild.overwritesOf(id), change).writes);
  }

  private overwritePlan(current: readonly Overwrite[], change: OverwriteChange) {
    const { guildId, botId, botPermissions } = this.guild;
    const plan = planOverwrites({ guildId, botId, botPermissions, current, change });
    if (!plan.ok) throw new Error(plan.reason);
    return plan;
  }

  ownEntries(game: SimGame): Set<string> {
    const own = [...this.guild.channel(game.channelId!).overwrites.values()].filter(
      (o) =>
        o.type === OVERWRITE_MEMBER &&
        o.id !== this.guild.botId &&
        (o.allow & PERMISSIONS.viewChannel) !== 0n,
    );
    return new Set(own.map((o) => o.id));
  }

  private otherEntries(game: SimGame): number {
    if (game.channelId === null) return 0;
    return this.guild.channel(game.channelId).overwrites.size - this.ownEntries(game).size;
  }

  private roleOnChannel(game: SimGame): boolean {
    return game.roleId !== null && this.guild.channel(game.channelId!).overwrites.has(game.roleId);
  }

  // -- Categories ----------------------------------------------------------

  categoryStates(kind: CategoryKind): CategoryState[] {
    return this.categories
      .filter((c) => c.kind === kind)
      .map((c) => ({
        ordinal: c.ordinal,
        rangeStart: c.rangeStart,
        managed: c.managed,
        channels: this.guild.childrenOf(c.discordId).length,
      }));
  }

  placedGames(kind: CategoryKind): PlacedGame[] {
    return [...this.games.values()].flatMap((g) => {
      if (g.channelId === null) return [];
      const parent = this.guild.channel(g.channelId).parentId;
      const category = this.categories.find((c) => c.kind === kind && c.discordId === parent);
      return category
        ? [
            {
              guildGameId: g.id,
              sortKey: g.sortKey,
              ordinal: category.ordinal,
              placedBy: g.placedBy,
            },
          ]
        : [];
    });
  }

  private place(kind: CategoryKind, game: SimGame) {
    return planPlacement({
      baseName: kind === 'games' ? GAMES_CATEGORY_NAME : ARCHIVE_CATEGORY_NAME,
      categories: this.categoryStates(kind),
      games: this.placedGames(kind).filter((g) => g.guildGameId !== game.id),
      sortKey: game.sortKey,
    });
  }

  private categoryId(kind: CategoryKind, ordinal: number): string {
    return this.category(kind, ordinal).discordId;
  }

  private category(kind: CategoryKind, ordinal: number): SimCategory {
    const category = this.categories.find((c) => c.kind === kind && c.ordinal === ordinal);
    if (!category) throw new Error(`no ${kind} category ${ordinal}`);
    return category;
  }

  private tidyCategories(): void {
    for (const kind of ['games', 'archive'] as const) {
      this.runCategorySteps(
        kind,
        planEmptyCategories({
          baseName: kind === 'games' ? GAMES_CATEGORY_NAME : ARCHIVE_CATEGORY_NAME,
          categories: this.categoryStates(kind),
          games: this.placedGames(kind),
        }),
      );
    }
  }

  private runCategorySteps(kind: CategoryKind, steps: readonly CategoryStep[]): void {
    for (const step of steps) {
      switch (step.kind) {
        case 'create_category': {
          const { id } = this.guild.createChannel({ kind: 'category', name: step.name });
          this.categories.push({
            kind,
            ordinal: step.ordinal,
            discordId: id,
            rangeStart: step.rangeStart,
            managed: true,
          });
          break;
        }
        case 'move_channel':
          this.guild.editChannel(this.games.get(step.guildGameId)!.channelId!, {
            parentId: this.categoryId(kind, step.toOrdinal),
          });
          break;
        case 'rename_category':
          this.guild.editChannel(this.categoryId(kind, step.ordinal), { name: step.name });
          break;
        case 'set_range':
          this.category(kind, step.ordinal).rangeStart = step.rangeStart;
          break;
        case 'delete_category': {
          const category = this.category(kind, step.ordinal);
          this.guild.deleteChannel(category.discordId);
          this.categories.splice(this.categories.indexOf(category), 1);
          break;
        }
        case 'sort':
          break;
      }
    }
  }
}
