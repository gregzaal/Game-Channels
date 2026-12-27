/** What managing needs, so it can be built and tested before the games feature has it. */
import type { GuildSettings } from '@game-channels/core';
import type { MessageView } from '../../ui/components.js';
import type { RequestInput } from '../../ui/views/requests.js';
import type { DeleteNoticeInput, QuietReportInput } from '../../ui/views/updates.js';
import type { GameRef, GamesService } from '../games/service.js';

export interface GameDetail {
  id: number;
  name: string;
  /** The game's channel, or its thread. */
  channelId: string;
  channelName: string;
  archived: boolean;
  thread: boolean;
  roleId: string | null;
  members: number;
  week: number;
  matchNames: string[];
  /** Its place in the category. Null where the bot doesn't sort. */
  place: 'kept' | 'sorted' | null;
  /** It was the server's before, and can be made as open as it was. */
  canReopen: boolean;
  /** Set when this game looks like a launcher for one that already has a channel. */
  launcherOf?: { name: string };
}

export interface ManagedGame {
  id: number;
  name: string;
  archived: boolean;
  week: number;
}

type Unknown = { result: 'unknown_game' };

/**
 * Every change is idempotent, so a second press or a second admin gets `already` or
 * `unknown_game`, never an error. Work that takes long is recorded and started before the
 * call returns, which is what `done`, `merged` and `deleted` mean.
 */
export interface ManageService extends Pick<GamesService, 'resolveRemoved'> {
  /** Every game the bot manages, archived ones included. */
  listGames(guildId: string): Promise<ManagedGame[]>;
  gameDetail(guildId: string, gameId: number): Promise<GameDetail | null>;
  editGame(
    guildId: string,
    gameId: number,
    change: { name: string; matchNames: string[]; channelId: string | null },
  ): Promise<'ok' | 'unknown_game' | 'channel_unusable' | 'name_taken'>;
  merge(
    guildId: string,
    fromId: number,
    intoId: number,
    old: 'archive' | 'delete',
    byUserId: string,
  ): Promise<
    | { result: 'merged'; into: GameRef; moved: number; fromName: string; intoName: string }
    /** Not everyone fits, so nothing was done. */
    | { result: 'no_room'; into: GameRef; people: number; room: number }
    | Unknown
  >;
  /** Keeps its channel where it is in the category, or sorts it again. False when it is gone. */
  placeKept(guildId: string, gameId: number, kept: boolean): Promise<boolean>;
  /** Gives a channel back as it was. Null when that isn't possible. */
  reopen(guildId: string, gameId: number): Promise<{ channelId: string } | null>;
  archive(guildId: string, gameId: number, byUserId: string): Promise<Done>;
  restore(guildId: string, gameId: number, byUserId: string): Promise<Done>;
  ignore(guildId: string, gameId: number, byUserId: string): Promise<Done>;
  deleteGame(
    guildId: string,
    gameId: number,
    byUserId: string,
  ): Promise<{ result: 'deleted'; channelName: string } | Unknown>;
  undoManage(
    guildId: string,
    gameId: number,
    byUserId: string,
  ): Promise<
    | { result: 'undone'; name: string }
    /** `names_gone`: what the game was recognised by belongs to another one by now. */
    | { result: 'too_late'; name: string; why?: 'names_gone' }
  >;

  /** A suggestion card, by `updates.id`. */
  suggestion(guildId: string, updateId: number): Promise<(RequestInput & { open: boolean }) | null>;
  resolveSuggestion(
    guildId: string,
    updateId: number,
    choice: { action: 'create' | 'later' | 'never' } | { action: 'merge'; intoId: number },
    byUserId: string,
  ): Promise<SuggestionResult>;
  undoSuggestion(
    guildId: string,
    updateId: number,
    byUserId: string,
  ): Promise<{ result: 'undone' | 'too_late' }>;

  /**
   * Brings games back from a quiet report. The report comes back as it now stands, so that
   * the card can be redrawn. Null when the report is gone.
   */
  reportBack(
    guildId: string,
    updateId: number,
    gameIds: number[] | 'all',
    byUserId: string,
  ): Promise<Omit<QuietReportInput, 'updateId'> | null>;

  /**
   * Keeps channels named in a 30 day notice. A kept channel is exempt from deleting old
   * archives until someone changes that. The notice comes back as it now stands, including
   * what has been deleted and whether the setting is off. Null when the notice is gone.
   *
   * Whatever deletes must only take channels listed in a notice that was actually posted at
   * least 30 days before.
   */
  keepArchives(
    guildId: string,
    updateId: number,
    gameIds: number[] | 'all',
    byUserId: string,
  ): Promise<Omit<DeleteNoticeInput, 'updateId'> | null>;
}

export type Done = { result: 'done' | 'already'; name: string } | Unknown;

export type SuggestionResult =
  | {
      result: 'started';
      gameId: number;
      name: string;
      /** How many people had asked for it. With any, it can't be undone. */
      asked: number;
      restored: boolean;
      /** Set when the channel is there already. */
      channelId?: string;
    }
  | {
      result: 'later';
      name: string;
      askAgainAt: number;
      /** Who asked, and how long each has to wait. */
      refused: { userId: string; days: number }[];
      /** This many players give it a channel by itself all the same. */
      returnsAt: number | null;
    }
  | { result: 'never'; name: string; asked: number }
  | {
      result: 'merged';
      name: string;
      intoName: string;
      intoId: number;
      channelId: string;
      asked: number;
    }
  | { result: 'already_resolved' }
  /** Merging it would bring more people than fit. */
  | { result: 'no_room'; name: string; into: GameRef; people: number; room: number }
  | { result: 'failed'; name: string };

export interface ManageSettings {
  get(guildId: string): Promise<Pick<GuildSettings, 'deleteArchivedAfterDays'>>;
  /** `SettingsRepository.change`. */
  change(
    guildId: string,
    patch: { deleteArchivedAfterDays: GuildSettings['deleteArchivedAfterDays'] },
  ): Promise<unknown>;
}

/** The dashboard of `/setup` with its Space section open. */
export type SpaceDashboard = (guildId: string) => Promise<MessageView>;
