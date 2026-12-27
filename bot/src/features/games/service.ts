/**
 * What the rest of the bot uses of the games feature. Types only, so anything can import it.
 *
 * **Call every method that changes something from inside the server's queue turn.** An
 * interaction handler already is, unless it is `immediate`. Anything else goes through
 * `dispatcher.dispatch(guildId, ...)`. The methods never queue and wait, which would
 * deadlock. The exceptions are `onSighting`, which queues its own work, and the reads,
 * which can run anywhere.
 *
 * Long work, such as creating channels, is only started. It runs one step per queue turn,
 * survives a restart, and reports through a callback.
 *
 * Game ids are `guild_games.id` (`gameId`), except where a name says `catalogueId`, which
 * is `games.id`.
 */
export interface GamesService {
  // -- What people do ------------------------------------------------------------------------

  /** Also Rejoin: a person's own choice overrides having left. Works while paused. */
  join(who: Person, gameId: number): Promise<JoinResult>;
  /** Permanent until the person joins again. */
  leave(who: Person, gameId: number): Promise<LeaveResult>;
  /** The picker. Ids that no longer exist are skipped. */
  choose(who: Person, choice: { join: number[]; leave: number[] }): Promise<ChooseResult>;
  /** Off also deletes the person's activity rows. Detection must forget them too. */
  setAutoAdd(who: Person, on: boolean): Promise<void>;

  /**
   * `/addgame` for everyone else: asks the admins for a channel. Nothing is made before one
   * of them agrees.
   */
  ask(who: Person, game: { catalogueId: number; name: string }): Promise<AskResult>;
  /** What would keep someone from asking for a game nobody has heard of. Null if nothing. */
  cannotAsk(who: Person): Promise<Extract<AskResult, { result: 'off' | 'limit' | 'full' }> | null>;

  // -- What admins do ------------------------------------------------------------------------

  /**
   * Turns the server on and starts creating channels. Everything is recorded before this
   * returns, so a restart carries on. Games that already have a channel are skipped, and
   * pressing twice is harmless.
   */
  switchOn(input: {
    guildId: string;
    catalogueIds: number[];
    /** Channels that are there already, and whether each is to be used. */
    existing?: SwitchOnChannel[];
    /** Lets the bot sort the used ones as well. */
    sortToo?: boolean;
    onProgress?: (progress: Progress) => void;
  }): Promise<Progress>;

  /** `/addgame` for an admin. The daily cap and the create mode don't apply. */
  addGame(input: AddGameInput): Promise<AddGameResult>;
  /**
   * Whether a game may take over an existing channel or role. To call before asking the
   * admin to confirm. `addGame` checks again.
   */
  checkChannel(guildId: string, channelId: string): Promise<ChannelCheck>;
  checkRole(guildId: string, roleId: string): Promise<RoleCheck>;

  /** Paused: nobody is added and nothing is created by itself. People can still join and leave. */
  setPaused(guildId: string, paused: boolean): Promise<void>;

  /**
   * Makes the message at the top of every channel say what the settings say now. Call it
   * after changing them. Returns at once, and does nothing if they are up to date.
   */
  updateIntroductions(guildId: string): void;

  /** The two buttons on the card about a game's channel, or the directory, that a person deleted. */
  resolveRemoved(input: {
    guildId: string;
    updateId: number;
    choice: 'recreate' | 'stop';
    byUserId: string;
  }): Promise<ResolveRemovedResult>;

  // -- What detection reports ----------------------------------------------------------------

  /**
   * Someone was seen playing a game for the first time today. Send it once the activity row
   * is committed, because the count comes from the database. Returns at once and never
   * throws. A lost sighting is found again by the reconciler.
   */
  onSighting(sighting: Sighting): void;

  // -- Reads for views -----------------------------------------------------------------------

  status(guildId: string): Promise<ServerStatus>;
  /** Games with a channel people can use, in no particular order. */
  games(guildId: string): Promise<GameSummary[]>;
  /** One game in any state, or null. */
  game(guildId: string, gameId: number): Promise<GameSummary | null>;
  myGames(who: Person): Promise<MyGames>;
  space(guildId: string): Promise<Space>;

  /**
   * Called after anything the directory shows may have changed: a game, its members, or the
   * server being switched on. Often, so debounce. Returns a function that stops it.
   */
  onChanged(listener: (guildId: string) => void): () => void;
}

export interface Person {
  guildId: string;
  userId: string;
}

/** Fits the views' `GameRef`. */
export interface GameRef {
  id: number;
  name: string;
  /** The game's channel, or its thread. */
  channelId: string;
  thread?: boolean;
}

/** Why something that Discord has to do didn't happen. */
export type Problem =
  /** The bot lacks permissions. A card says which, and it carries on once they are back. */
  | 'permissions'
  /** Discord isn't answering properly. It is retried by itself. */
  | 'discord';

export type JoinResult =
  | { result: 'joined' | 'already'; game: GameRef }
  /** Its channel is still being made. The person is in as soon as it exists. */
  | { result: 'soon'; name: string }
  | { result: 'unknown_game' }
  /** No more people fit in the channel. */
  | { result: 'full'; name: string }
  | { result: 'failed'; name: string; problem: Problem };

export type LeaveResult =
  | { result: 'left'; game: { id: number; name: string } }
  | { result: 'not_in'; game: { id: number; name: string } }
  | { result: 'unknown_game' }
  /** Recorded, and finished by itself as soon as Discord allows it. */
  | { result: 'failed'; name: string; problem: Problem };

/** What an admin wants done with a channel that is there already. */
export interface SwitchOnChannel {
  /** The game in the catalogue. */
  gameId: number;
  channelId: string;
  roleId: string | null;
  /** False leaves it as it is, and the game gets no other channel. */
  use: boolean;
}

export type AskResult =
  /** `archived`: it is about bringing the channel back. `left`: more requests for now. */
  | { result: 'sent' | 'archived'; left: number }
  /** Someone else had asked already. */
  | { result: 'joined' }
  | { result: 'again' }
  | { result: 'exists' | 'in'; game: GameRef }
  /** The person is in it as soon as it exists. */
  | { result: 'making' }
  /** The admins said "Not now", to this person or to anyone. */
  | { result: 'wait' | 'later'; until: Date }
  | { result: 'never' }
  /** It has a channel that the bot leaves alone. */
  | { result: 'open'; channelId: string }
  | { result: 'limit'; until: Date }
  /** Too many requests are open. */
  | { result: 'full' }
  /** The server was never switched on. */
  | { result: 'off' };

export interface ChooseResult {
  joined: GameRef[];
  left: { id: number; name: string }[];
  /** Names of games that couldn't be changed now. */
  failed: string[];
}

export interface Progress {
  done: number;
  total: number;
  /** Games that couldn't get a channel, with a card each. Counted in `done`. */
  failed: number;
}

export interface AddGameInput {
  guildId: string;
  /** From the catalogue's repository, which finds or adds the name. */
  catalogueId: number;
  /** As the admin typed it. */
  name: string;
  /**
   * An existing channel or role to use. The channel becomes private to its members, and
   * whoever has an entry of their own on it stays. Everyone with the role becomes a member,
   * and the bot gives it to people who play the game. It never deletes the role.
   */
  channelId?: string | null;
  roleId?: string | null;
  /** The admin, whom a request for the game then says it was accepted by. */
  byUserId?: string;
  /** Called once, when the channel is ready or can't be made. `isIn` is about the admin. */
  onDone?: (
    outcome: { ok: true; game: GameRef; members: number; isIn: boolean } | { ok: false },
  ) => void;
}

export type AddGameResult =
  /** `restoring`: from the archive. */
  | { result: 'started'; gameId: number; restoring: boolean }
  /** `isIn` is about the admin. */
  | { result: 'exists'; game: GameRef; isIn: boolean }
  | Exclude<ChannelCheck | RoleCheck, { result: 'ok' }>;

/** `reason` is a sentence for the admin. */
export type ChannelCheck =
  | { result: 'ok' }
  /** It belongs to another game, or the bot can't use it. */
  | { result: 'channel_unusable' }
  /** The server or the bot needs it to stay as visible as it is. */
  | { result: 'channel_protected'; reason: string };
export type RoleCheck = { result: 'ok' } | { result: 'role_unusable'; reason: string };

export type ResolveRemovedResult =
  | { result: 'started' | 'stopped'; name: string }
  | { result: 'already_resolved' };

export interface Sighting {
  guildId: string;
  userId: string;
  /** `games.id`: what it counts for. */
  gameId: number;
  /** The server's game as detection knew it. Read again here, so it may be out of date. */
  guildGameId: number | null;
}

export interface ServerStatus {
  /** `new`: never switched on. */
  state: 'new' | 'on' | 'paused';
  /** Permissions the bot lacks, as Discord names them. */
  missingPermissions: string[];
  /** Games whose channels are being made now. */
  creating: number;
  /** Open problems, newest first. For `/setup`, as there may be no updates channel. */
  problems: OpenProblem[];
  /** Games that members asked for on cards that couldn't be posted. */
  unpostedRequests: string[];
}

export interface OpenProblem {
  updateId: number;
  subject: string;
  text: string;
  /** Offers the two buttons that {@link GamesService.resolveRemoved} answers. */
  choices?: 'removed';
}

export interface GameSummary {
  id: number;
  name: string;
  channelId: string | null;
  thread: boolean;
  archived: boolean;
  roleId: string | null;
  members: number;
  /** Different people who played it in the last 7 days. */
  week: number;
  createdAt: Date;
}

export interface MyGames {
  games: { id: number; name: string; channelId: string; source: 'auto' | 'self'; since: Date }[];
  /** `since` is when they left. */
  left: { id: number; name: string; since: Date }[];
  /** Games whose channel the bot leaves alone. Everyone who may see it does. */
  open?: { id: number; name: string; channelId: string }[];
  autoAdd: boolean;
}

export interface Space {
  /** Channels and categories, whoever made them. */
  channels: number;
  roles: number;
  categories: { name: string; games: number }[];
  archived: number;
  threads: number;
}
