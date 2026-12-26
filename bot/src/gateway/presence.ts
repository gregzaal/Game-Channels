import { ActivityType, Events } from 'discord.js';
import { z } from 'zod';

/** A game as Discord names it. Resolving it to a known game is the catalogue's job. */
export interface PlayedGame {
  /** Discord's application ID. Often missing, and not always the game's own. */
  applicationId: string | null;
  name: string;
}

export interface PlayingChange {
  userId: string;
  game: PlayedGame;
}

/**
 * What changed in one server.
 *
 * - `update`: one person started or stopped something.
 * - `sync`: Discord sent the server afresh (start, reconnect or invite). `started` holds
 *   everyone playing now who was not already known to be, which can be thousands.
 * - `removed`: the bot is no longer in the server.
 */
export interface PlayingChanges {
  guildId: string;
  source: 'update' | 'sync' | 'removed';
  started: PlayingChange[];
  stopped: PlayingChange[];
}

export interface PresenceStats {
  servers: number;
  playing: number;
  /** Presence updates received. */
  events: number;
  /** Payloads that could not be read. */
  unreadable: number;
}

/** The part of a discord.js client this needs. */
interface RawEmitter {
  on(event: string, listener: (packet: unknown, shardId: number) => void): unknown;
  off(event: string, listener: (packet: unknown, shardId: number) => void): unknown;
}

/** Type 0. Competing, streaming, listening, watching and custom statuses are ignored. */
const PLAYING: number = ActivityType.Playing;
const MAX_NAME = 128;

const id = z.string().regex(/^\d{1,20}$/);
/** Only what is kept. Every other field, such as details and state, is dropped here. */
const activitySchema = z.object({
  type: z.literal(PLAYING),
  name: z.string().trim().min(1),
  application_id: id.nullish().catch(null),
});
const presenceSchema = z.object({
  user: z.object({ id }),
  activities: z.array(z.unknown()).nullish().catch(null),
});
const updateSchema = presenceSchema.extend({ guild_id: id });
const memberSchema = z.object({ user: z.object({ id, bot: z.boolean().optional() }) });
const guildSchema = z.object({
  id,
  unavailable: z.boolean().optional(),
  members: z.array(z.unknown()).catch([]),
  presences: z.array(z.unknown()).catch([]),
});
const guildDeleteSchema = z.object({ id, unavailable: z.boolean().optional() });
const memberEventSchema = memberSchema.extend({ guild_id: id });
const readySchema = z.object({
  guilds: z.array(z.object({ id })),
  shard: z.tuple([z.number(), z.number()]).default([0, 1]),
});
const packetSchema = z.object({ t: z.string(), d: z.unknown() });

interface ServerState {
  /** False until Discord has sent the whole server, so nobody mistakes "unknown" for "empty". */
  synced: boolean;
  /** Only people playing something, each with their games. */
  playing: Map<string, PlayedGame[]>;
  bots: Set<string>;
}

const NOTHING: readonly PlayedGame[] = [];

function sameGame(a: PlayedGame, b: PlayedGame): boolean {
  return a.applicationId === b.applicationId && a.name === b.name;
}

/** The games in an activity list, once each. Another activity may come first, so all are read. */
function gamesIn(activities: readonly unknown[] | null | undefined): PlayedGame[] {
  const games: PlayedGame[] = [];
  for (const raw of activities ?? []) {
    const parsed = activitySchema.safeParse(raw);
    if (!parsed.success) continue;
    const game: PlayedGame = {
      applicationId: parsed.data.application_id ?? null,
      name: parsed.data.name.slice(0, MAX_NAME),
    };
    // One game open on two devices arrives as two activities.
    if (!games.some((g) => sameGame(g, game))) games.push(game);
  }
  return games;
}

/**
 * Who is playing what right now, read from raw gateway events.
 *
 * Nothing else about a presence is kept, and nothing here is logged. Bots are skipped where
 * Discord has said that they are bots, but a presence update doesn't say so: check anyone
 * unknown before giving them access to anything.
 *
 * Changes are delivered in a microtask, after discord.js has handled the same packet, so a
 * listener finds the server in its cache.
 */
export class PresenceReader {
  private readonly servers = new Map<string, ServerState>();
  private readonly listeners = new Set<(changes: PlayingChanges) => void>();
  private events = 0;
  private unreadable = 0;

  constructor(
    private readonly deps: {
      /** Called when a listener throws, which must not stop the gateway. */
      onListenerError?: (err: unknown) => void;
      onPresenceEvent?: () => void;
    } = {},
  ) {}

  /** Starts reading. Attach before login, or the first servers are missed. */
  attach(client: RawEmitter): () => void {
    const listener = (packet: unknown): void => this.handle(packet);
    client.on(Events.Raw, listener);
    return () => void client.off(Events.Raw, listener);
  }

  onChange(listener: (changes: PlayingChanges) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** False until Discord has sent the whole server. An empty answer before then means nothing. */
  isSynced(guildId: string): boolean {
    return this.servers.get(guildId)?.synced ?? false;
  }

  /** Every server something is known about. */
  guildIds(): string[] {
    return [...this.servers.keys()];
  }

  /** Everyone playing something in a server now, with one entry per game. */
  *playingIn(guildId: string): Generator<PlayingChange> {
    for (const [userId, games] of this.servers.get(guildId)?.playing ?? []) {
      for (const game of games) yield { userId, game };
    }
  }

  gamesOf(guildId: string, userId: string): readonly PlayedGame[] {
    return this.servers.get(guildId)?.playing.get(userId) ?? NOTHING;
  }

  get stats(): PresenceStats {
    let playing = 0;
    for (const server of this.servers.values()) playing += server.playing.size;
    return {
      servers: this.servers.size,
      playing,
      events: this.events,
      unreadable: this.unreadable,
    };
  }

  /** One raw gateway packet. Events this doesn't know are ignored. */
  handle(raw: unknown): void {
    const packet = packetSchema.safeParse(raw);
    if (!packet.success) return;
    const { t, d } = packet.data;
    switch (t) {
      case 'PRESENCE_UPDATE':
        return this.onPresence(d);
      case 'GUILD_CREATE':
        return this.onGuild(d);
      case 'GUILD_DELETE':
        return this.onGuildGone(d);
      case 'GUILD_MEMBER_ADD':
        return this.onMemberAdd(d);
      case 'GUILD_MEMBER_REMOVE':
        return this.onMemberRemove(d);
      case 'READY':
        return this.onReady(d);
      default:
    }
  }

  private read<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, data: unknown): T | undefined {
    const parsed = schema.safeParse(data);
    if (parsed.success) return parsed.data;
    this.unreadable += 1;
    return undefined;
  }

  private onPresence(d: unknown): void {
    this.events += 1;
    this.deps.onPresenceEvent?.();
    const presence = this.read(updateSchema, d);
    if (!presence) return;
    const server = this.serverFor(presence.guild_id);
    const userId = presence.user.id;
    if (server.bots.has(userId)) return;
    const started: PlayingChange[] = [];
    const stopped: PlayingChange[] = [];
    this.replace(server, userId, gamesIn(presence.activities), started, stopped);
    this.emit({ guildId: presence.guild_id, source: 'update', started, stopped });
  }

  /**
   * Discord sends the whole server on start, on reconnect after a lost session, after an
   * outage and on invite. People missing from the list are offline or playing nothing.
   */
  private onGuild(d: unknown): void {
    const guild = this.read(guildSchema, d);
    if (!guild || guild.unavailable) return;
    const server = this.serverFor(guild.id);
    server.synced = true;
    for (const raw of guild.members) {
      const member = memberSchema.safeParse(raw);
      if (member.success && member.data.user.bot) server.bots.add(member.data.user.id);
    }

    const now = new Map<string, PlayedGame[]>();
    for (const raw of guild.presences) {
      const presence = this.read(presenceSchema, raw);
      if (!presence || server.bots.has(presence.user.id)) continue;
      const games = gamesIn(presence.activities);
      if (games.length > 0) now.set(presence.user.id, games);
    }

    const started: PlayingChange[] = [];
    const stopped: PlayingChange[] = [];
    for (const userId of [...server.playing.keys()]) {
      if (!now.has(userId)) this.replace(server, userId, [], started, stopped);
    }
    for (const [userId, games] of now) this.replace(server, userId, games, started, stopped);
    this.emit({ guildId: guild.id, source: 'sync', started, stopped });
  }

  private onGuildGone(d: unknown): void {
    const guild = this.read(guildDeleteSchema, d);
    if (!guild) return;
    if (guild.unavailable) {
      // An outage. Keep what is known, and wait for Discord to send the server again.
      const server = this.servers.get(guild.id);
      if (server) server.synced = false;
      return;
    }
    this.drop(guild.id);
  }

  private onMemberAdd(d: unknown): void {
    const member = this.read(memberEventSchema, d);
    if (member?.user.bot) this.serverFor(member.guild_id).bots.add(member.user.id);
  }

  private onMemberRemove(d: unknown): void {
    const member = this.read(memberEventSchema, d);
    const server = member && this.servers.get(member.guild_id);
    if (!server) return;
    server.bots.delete(member.user.id);
    const stopped: PlayingChange[] = [];
    this.replace(server, member.user.id, [], [], stopped);
    this.emit({ guildId: member.guild_id, source: 'update', started: [], stopped });
  }

  /**
   * A new session. Its server list is the only sign that the bot was removed from one while
   * disconnected. Every server still on it is sent again, so none counts as synced until then.
   */
  private onReady(d: unknown): void {
    const ready = this.read(readySchema, d);
    if (!ready) return;
    const current = new Set(ready.guilds.map((g) => g.id));
    const [shardId, shardCount] = ready.shard;
    for (const [guildId, server] of [...this.servers]) {
      if (Number((BigInt(guildId) >> 22n) % BigInt(shardCount)) !== shardId) continue;
      if (current.has(guildId)) server.synced = false;
      else this.drop(guildId);
    }
  }

  private drop(guildId: string): void {
    const stopped = [...this.playingIn(guildId)];
    this.servers.delete(guildId);
    this.emit({ guildId, source: 'removed', started: [], stopped });
  }

  private serverFor(guildId: string): ServerState {
    let server = this.servers.get(guildId);
    if (!server) {
      server = { synced: false, playing: new Map(), bots: new Set() };
      this.servers.set(guildId, server);
    }
    return server;
  }

  /** Sets what one person is playing, and records the difference. */
  private replace(
    server: ServerState,
    userId: string,
    games: PlayedGame[],
    started: PlayingChange[],
    stopped: PlayingChange[],
  ): void {
    const before = server.playing.get(userId) ?? NOTHING;
    for (const game of before) {
      if (!games.some((g) => sameGame(g, game))) stopped.push({ userId, game });
    }
    for (const game of games) {
      if (!before.some((g) => sameGame(g, game))) started.push({ userId, game });
    }
    if (games.length > 0) server.playing.set(userId, games);
    else server.playing.delete(userId);
  }

  private emit(changes: PlayingChanges): void {
    if (changes.source === 'update' && !changes.started.length && !changes.stopped.length) return;
    queueMicrotask(() => {
      for (const listener of this.listeners) {
        try {
          listener(changes);
        } catch (err) {
          this.deps.onListenerError?.(err);
        }
      }
    });
  }
}
