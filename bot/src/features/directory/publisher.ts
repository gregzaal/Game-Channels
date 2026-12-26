/** Makes the directory message in a server match its games. */
import { createHash } from 'node:crypto';
import { directoryView, type DirectoryGame } from '../../ui/views/directory.js';
import type { DirectoryDiscord, DirectoryStore } from './types.js';

/** How far back a channel the bot made and didn't record is looked for. */
const ADOPT_MS = 24 * 60 * 60_000;

export interface PublisherDeps {
  /** Null when the server should have no directory, such as before switch-on. */
  loadDirectory(guildId: string): Promise<DirectoryGame[] | null>;
  store: DirectoryStore;
  discord: DirectoryDiscord;
  /**
   * The channel was deleted. Raise the "ask" card. It is called again each time the
   * directory would be written, so it must not post a second card while one is open.
   */
  onChannelMissing(guildId: string): Promise<void>;
  /** Whether playing a game is enough to be added here. */
  addsEveryone?: (guildId: string) => Promise<boolean>;
  /** True to leave out components older Discord apps can't show. */
  plain?: () => Promise<boolean>;
  now?: () => number;
}

export type PublishResult = 'sent' | 'edited' | 'unchanged' | 'channel_missing' | 'off';

export interface PublishOptions {
  /** Look for the message even if nothing changed, to notice that it was deleted. */
  verify?: boolean;
}

/** Call only from inside the server's queue. */
export class DirectoryPublisher {
  constructor(private readonly deps: PublisherDeps) {}

  async publish(guildId: string, options: PublishOptions = {}): Promise<PublishResult> {
    const { store, discord } = this.deps;
    const games = await this.deps.loadDirectory(guildId);
    if (!games) return 'off';
    const addsEveryone = (await this.deps.addsEveryone?.(guildId)) ?? true;
    const view = directoryView(
      { games, addsEveryone },
      { plain: (await this.deps.plain?.()) ?? false },
    );
    const hash = createHash('sha256').update(JSON.stringify(view)).digest('hex');

    const record = await store.get(guildId);
    let { channelId } = record;
    const { messageId } = record;
    if (!channelId) {
      const since = new Date((this.deps.now?.() ?? Date.now()) - ADOPT_MS);
      ({ channelId } = await discord.createDirectoryChannel(guildId, { adoptCreatedAfter: since }));
      await store.saveChannel(guildId, channelId);
    } else if (messageId) {
      const same = record.contentHash === hash;
      if (same && !options.verify) return 'unchanged';
      const state = same
        ? await discord.checkDirectoryMessage(guildId, channelId, messageId)
        : await discord.editDirectoryMessage(guildId, channelId, messageId, view);
      if (state === 'channel_gone') return this.missing(guildId);
      if (state === 'ok') {
        if (same) return 'unchanged';
        await store.saveMessage(guildId, messageId, hash);
        return 'edited';
      }
    }

    // No message yet, or it was deleted. One sent just before a crash is taken over.
    const found = await discord.findDirectoryMessage(guildId, channelId);
    if (found) {
      const state = await discord.editDirectoryMessage(guildId, channelId, found.messageId, view);
      if (state === 'channel_gone') return this.missing(guildId);
      if (state === 'ok') {
        await store.saveMessage(guildId, found.messageId, hash);
        return 'edited';
      }
    }
    const sent = await discord.sendDirectoryMessage(guildId, channelId, view);
    await store.saveMessage(guildId, sent.messageId, hash);
    return 'sent';
  }

  private async missing(guildId: string): Promise<PublishResult> {
    await this.deps.onChannelMissing(guildId);
    return 'channel_missing';
  }
}
