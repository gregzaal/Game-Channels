import {
  ARCHIVE_CATEGORY_NAME,
  GAMES_CATEGORY_NAME,
  isMisplaced,
  lastPosition,
  orderCategories,
  OVERWRITE_MEMBER,
  PERMISSIONS,
  planEmptyCategories,
  planPlacement,
  planPositions,
  type CategoryState,
  type CategoryStep,
  type GuildResourceRow,
  type Overwrite,
  type PlacementPlan,
  type PositionedChannel,
} from '@game-channels/core';
import type { GamesContext } from './context.js';
import { findLost, type ChannelInfo, type Result } from './discordActions.js';
import type { Sorting } from './sorting.js';

/** The games whose channels belong in each kind of category. */
const AREAS = {
  games_category: { name: GAMES_CATEGORY_NAME, states: ['creating', 'active'] },
  archive_category: { name: ARCHIVE_CATEGORY_NAME, states: ['archived'] },
} as const;
export type CategoryKind = keyof typeof AREAS;
const FULL = 'A category holds 50 channels at most';

/** Discord hasn't sent the server, so nothing about it can be concluded. */
export class ServerUnavailableError extends Error {
  constructor() {
    super('The server is not available');
    this.name = 'ServerUnavailableError';
  }
}

export interface Layout {
  channels: ChannelInfo[];
  resources: GuildResourceRow[];
  categories: CategoryState[];
  /** What the next category is named after. */
  baseName: string;
  /** Games that have to go back in one of these categories. */
  misplaced: number[];
}

const DONE: Result = { ok: true, value: undefined };

/** Passes on a failure, unless it only says that the thing is gone. */
const unlessGone = (result: Result<unknown>): Result =>
  result.ok || result.failure.kind === 'missing' ? DONE : result;

export interface PlacedPlan extends PlacementPlan {
  /** The categories are full, and no other may be made now. */
  onHold: boolean;
  /** It needs another category, and the server is too full for one. */
  noRoom: boolean;
}

/**
 * The bot's categories for games, or those for archives: which one a channel goes in, and
 * making another when they are full.
 */
export class Placement {
  private readonly baseName: string;

  constructor(
    private readonly ctx: GamesContext,
    readonly kind: CategoryKind = 'games_category',
    /** The archive has none, and keeps the order in which channels came. */
    private readonly sorting?: Pick<Sorting, 'place' | 'keep'>,
  ) {
    this.baseName = AREAS[kind].name;
  }

  /**
   * Reads the categories, and accepts what people did to them: a renamed one is theirs to
   * name from now on, and a deleted one is forgotten. Don't call it while a saved plan is
   * being carried out.
   */
  async read(guildId: string): Promise<Layout> {
    const { discord, resources, games, logger } = this.ctx.deps;
    const channels = discord.cachedChannels(guildId);
    if (!channels) throw new ServerUnavailableError();

    const kept: GuildResourceRow[] = [];
    for (const row of await resources.list(guildId, this.kind)) {
      let channel = channels.find((c) => c.id === row.discordId);
      if (!channel) {
        // Missing from the cache proves nothing.
        const found = await discord.getChannel(guildId, row.discordId);
        if (!found.ok && found.failure.kind === 'missing') {
          logger.info({ guildId, categoryId: row.discordId }, 'a category is gone');
          await resources.remove(guildId, this.kind, row.ordinal);
          continue;
        }
        if (!found.ok) continue;
        channel = found.value;
        channels.push(channel);
      }
      if (row.managed && !channel.hidden && row.name !== null && channel.name !== row.name) {
        await resources.update(guildId, this.kind, row.ordinal, { managed: false });
        row.managed = false;
      }
      kept.push(row);
    }

    const isArchive = this.kind === 'archive_category';
    const ours = new Set(kept.map((r) => r.discordId));
    const archives = isArchive
      ? ours
      : new Set((await resources.list(guildId, 'archive_category')).map((r) => r.discordId));
    const all = new Set(channels.flatMap((c) => (c.kind === 'category' ? c.id : [])));
    const parents = new Map(channels.map((c) => [c.id, c.parentId]));
    // One that a person named, or that was theirs from the start.
    const [first] = orderCategories(kept);
    const theirs =
      first && !first.managed && !isArchive
        ? channels.find((c) => c.id === first.discordId && !c.hidden)?.name
        : undefined;
    return {
      channels,
      resources: kept,
      // Room for a number after it.
      baseName: theirs?.slice(0, 95) ?? this.baseName,
      categories: kept.map((r) => ({
        ordinal: r.ordinal,
        managed: r.managed,
        channels: channels.filter((c) => c.parentId === r.discordId).length,
      })),
      misplaced: (await games.list(guildId, AREAS[this.kind].states)).flatMap((g) => {
        const parentId = g.channelId ? parents.get(g.channelId) : undefined;
        if (parentId === undefined) return [];
        const place = { placedBy: g.placedBy, parentId, savedParentId: g.parentId };
        return isMisplaced(place, { ours, archives, all, isArchive }) ? [g.id] : [];
      }),
    };
  }

  /** Where a channel should go, and what has to happen first. */
  async plan({ categories, channels, baseName }: Layout): Promise<PlacedPlan> {
    const { hold, limits } = await this.ctx.policy();
    const plan = planPlacement({
      baseName,
      categories,
      capacity: limits.categorySize,
    });
    return {
      ...plan,
      onHold: hold && categories.length > 0 && plan.steps.length > 0,
      noRoom: plan.newCategories > 0 && channels.length + plan.newCategories > limits.threadsFrom,
    };
  }

  planEmpty({ categories }: Layout): CategoryStep[] {
    return planEmptyCategories(categories);
  }

  /** Deletes categories of the bot's that hold nothing any more. Failing is harmless. */
  async tidy(guildId: string): Promise<void> {
    if ((await this.ctx.policy()).hold) return;
    for (const step of this.planEmpty(await this.read(guildId))) {
      const result = await this.run(guildId, step, this.ctx.now(), false);
      if (!result.ok) {
        this.ctx.deps.logger.warn({ guildId, failure: result.failure }, 'could not tidy up');
        return;
      }
    }
  }

  /** Whether a channel has to go back in one of the categories. */
  async isUntidy(guildId: string): Promise<boolean> {
    return (await this.read(guildId)).misplaced.length > 0;
  }

  async categoryId(guildId: string, ordinal: number): Promise<string | undefined> {
    const rows = await this.ctx.deps.resources.list(guildId, this.kind);
    return rows.find((r) => r.ordinal === ordinal)?.discordId;
  }

  /** As the bot named it. */
  async nameOf(guildId: string, ordinal: number): Promise<string> {
    const rows = await this.ctx.deps.resources.list(guildId, this.kind);
    return rows.find((r) => r.ordinal === ordinal)?.name ?? this.baseName;
  }

  /**
   * Carries out one step of a saved plan. Doing it twice changes nothing.
   *
   * @param since when the operation began, to recognise a category made just before a crash
   * @param again whether this step may have run before
   */
  async run(guildId: string, step: CategoryStep, since: Date, again: boolean): Promise<Result> {
    const { discord, resources } = this.ctx.deps;
    switch (step.kind) {
      case 'create_category':
        return this.create(guildId, step, since, again);
      case 'move_channel':
        return this.move(guildId, step);
      case 'delete_category': {
        const id = await this.categoryId(guildId, step.ordinal);
        if (!id) return DONE;
        // Read fresh: a person may have put a channel of their own in it.
        const list = await discord.listChannels(guildId);
        if (!list.ok) return list;
        if (list.value.some((c) => c.parentId === id)) return DONE;
        const result = await discord.deleteChannel(guildId, id, 'Empty category');
        if (result.ok) await resources.remove(guildId, this.kind, step.ordinal);
        return result;
      }
      case 'sort':
        return this.sort(guildId);
      default:
        // From a plan that an older version saved.
        return DONE;
    }
  }

  private async create(
    guildId: string,
    step: Extract<CategoryStep, { kind: 'create_category' }>,
    since: Date,
    again: boolean,
  ): Promise<Result> {
    const { discord, resources } = this.ctx.deps;
    const { ordinal, name } = step;
    const known = await resources.list(guildId, this.kind);
    if (known.some((r) => r.ordinal === ordinal)) return DONE;
    let id: string | undefined;
    if (again) {
      const list = await discord.listChannels(guildId);
      if (!list.ok) return list;
      id = findLost(list.value, {
        kind: 'category',
        name,
        createdAfter: since,
        overwrites: this.mark(),
        taken: new Set(known.map((r) => r.discordId)),
      })?.id;
    }
    if (!id) {
      const made = await discord.createChannel(
        guildId,
        { kind: 'category', name, overwrites: this.mark() },
        this.baseName,
      );
      if (!made.ok) return made;
      id = made.value.id;
    }
    await resources.put({ guildId, kind: this.kind, ordinal, discordId: id, name });
    return DONE;
  }

  /**
   * An entry for the bot itself, which changes nothing and tells its category from one a
   * person made under the same name.
   */
  private mark(): Overwrite[] {
    const id = this.ctx.deps.discord.botId;
    return [{ id, type: OVERWRITE_MEMBER, allow: PERMISSIONS.viewChannel, deny: 0n }];
  }

  private async move(
    guildId: string,
    step: Extract<CategoryStep, { kind: 'move_channel' }>,
  ): Promise<Result> {
    const { discord, games } = this.ctx.deps;
    const { guildGameId: gameId, toOrdinal, between = false } = step;
    const game = await games.get(guildId, gameId);
    const parentId = await this.categoryId(guildId, toOrdinal);
    if (!game?.channelId || !parentId) return DONE;
    const channel = discord.cachedChannel(guildId, game.channelId);
    const now = channel?.parentId ?? null;
    // Someone has put it elsewhere since this was planned.
    if (between && now !== parentId && now !== game.parentId) return DONE;
    // All that move between the bot's categories are sorted together afterwards.
    const place = (): Promise<Result> =>
      between ? Promise.resolve(DONE) : this.place(guildId, game.channelId!);
    // Saved first, so that stopping in between never looks like a person's move.
    await games.update(gameId, { parentId });
    if (now === parentId) return place();
    const reason = between ? 'Sorted by activity' : FULL;
    const result = await discord.editChannel(guildId, game.channelId, { parentId }, reason);
    if (result.ok) return place();
    if (result.failure.kind === 'missing') return DONE;
    await games.update(gameId, { parentId: now });
    // Someone filled it meanwhile. The channel stays where it is and is placed again later.
    return result.failure.kind === 'limit' ? DONE : result;
  }

  /** Puts the bot's categories one after the other. On hold everything stays where it is. */
  private async sort(guildId: string): Promise<Result> {
    if ((await this.ctx.policy()).hold) return DONE;
    const { discord, resources } = this.ctx.deps;
    const rows = orderCategories(await resources.list(guildId, this.kind));
    const positions = planPositions(
      this.positioned(guildId),
      rows.map((r) => r.discordId),
    );
    if (positions.length === 0) return DONE;
    // One that is gone by now is no reason to stop.
    return unlessGone(await discord.setPositions(guildId, positions, FULL));
  }

  /**
   * Puts a channel that is new in its category where it belongs, which is the end unless
   * channels are sorted there. Doing it twice changes nothing.
   */
  async place(guildId: string, channelId: string): Promise<Result> {
    if (this.sorting) return this.sorting.place(guildId, channelId);
    const position = lastPosition(this.positioned(guildId), channelId);
    if (position === null) return DONE;
    const { discord } = this.ctx.deps;
    const reason = 'New channels go last';
    return unlessGone(await discord.setPositions(guildId, [{ id: channelId, position }], reason));
  }

  /** Leaves a channel where it is, also when the others are sorted. */
  async keep(guildId: string, channelId: string): Promise<void> {
    await this.sorting?.keep(guildId, [channelId]);
  }

  private positioned(guildId: string): PositionedChannel[] {
    const channels = this.ctx.deps.discord.cachedChannels(guildId);
    if (!channels) throw new ServerUnavailableError();
    return channels.map((c) => ({ ...c, isCategory: c.kind === 'category' }));
  }
}
