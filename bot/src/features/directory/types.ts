/**
 * What the directory needs besides the games service, so it can be built and tested without
 * a database or Discord. The wiring supplies these.
 */
import type { MessageView } from '../../ui/components.js';

export interface DirectoryRecord {
  channelId?: string | undefined;
  messageId?: string | undefined;
  contentHash?: string | undefined;
  /** An admin chose to do without a directory after the channel was deleted. */
  unwanted?: boolean;
}

/** The `directory_channel` and `directory_message` rows of `guild_resources`. */
export interface DirectoryStore {
  get(guildId: string): Promise<DirectoryRecord>;
  saveChannel(guildId: string, channelId: string): Promise<void>;
  saveMessage(guildId: string, messageId: string, contentHash: string): Promise<void>;
}

export type MessageState = 'ok' | 'message_gone' | 'channel_gone';

/** Implemented by the Discord actions module. Errors other than "it is gone" are thrown. */
export interface DirectoryDiscord {
  /**
   * Creates #pick-your-games: everyone reads, only the bot writes. With `adoptCreatedAfter`
   * it first takes over one it made and lost track of, so that a crash never leaves two.
   */
  createDirectoryChannel(
    guildId: string,
    options: { adoptCreatedAfter?: Date },
  ): Promise<{ channelId: string }>;
  /** The bot's own directory message in the channel, if there is one. */
  findDirectoryMessage(guildId: string, channelId: string): Promise<{ messageId: string } | null>;
  sendDirectoryMessage(
    guildId: string,
    channelId: string,
    view: MessageView,
  ): Promise<{ messageId: string }>;
  editDirectoryMessage(
    guildId: string,
    channelId: string,
    messageId: string,
    view: MessageView,
  ): Promise<MessageState>;
  /** A read, so that a deletion is noticed without spending an edit. */
  checkDirectoryMessage(
    guildId: string,
    channelId: string,
    messageId: string,
  ): Promise<MessageState>;
}
