import {
  MessageFlags,
  type ChatInputCommandInteraction,
  type InteractionEditReplyOptions,
  type InteractionReplyOptions,
  type InteractionUpdateOptions,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';

export type RepliableInteraction =
  | ChatInputCommandInteraction
  | MessageComponentInteraction
  | ModalSubmitInteraction;

/**
 * Discord drops an interaction nobody has acknowledged after 3 seconds. This leaves time
 * for the request itself.
 */
export const DEFER_AFTER_MS = 1_500;

const V2 = MessageFlags.IsComponentsV2;

function hasComponentsV2(flags: InteractionReplyOptions['flags']): boolean {
  if (flags === undefined) return false;
  const list: readonly unknown[] = Array.isArray(flags) ? flags : [flags];
  return list.some((f) => (typeof f === 'number' ? (f & V2) !== 0 : f === 'IsComponentsV2'));
}

/**
 * Answers one interaction without the handler having to know what has been sent already.
 *
 * Work waits its turn in the server's queue, so a handler can start late. If nothing has been
 * sent after {@link DEFER_AFTER_MS}, this acknowledges by itself, and later calls edit or
 * follow up instead. Calls are sent one at a time, so the acknowledgement can't overtake a
 * reply that is on its way.
 */
export class Responder {
  private tail: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** A command was acknowledged with "thinking", and its first reply must replace that. */
  private placeholder = false;

  constructor(
    private readonly interaction: RepliableInteraction,
    private readonly isPublic: boolean,
    private readonly onError: (err: unknown) => void,
  ) {}

  /** Acknowledges by itself if the handler takes too long. */
  startTimer(): void {
    this.timer = setTimeout(() => void this.defer().catch(this.onError), DEFER_AFTER_MS);
    this.timer.unref();
  }

  stopTimer(): void {
    clearTimeout(this.timer);
  }

  /** Whether anything has been sent. */
  get acknowledged(): boolean {
    return this.interaction.deferred || this.interaction.replied;
  }

  /** Buys time. For a button, select or modal on a message, that message stays as it is. */
  defer(): Promise<void> {
    return this.queued(async () => {
      if (this.acknowledged) return;
      const onMessage = this.onMessage();
      if (onMessage) {
        await onMessage.deferUpdate();
      } else {
        await this.interaction.deferReply(this.isPublic ? {} : { flags: MessageFlags.Ephemeral });
        this.placeholder = true;
      }
    });
  }

  /** Sends a new message, shown only to the person unless the handler is public. */
  reply(payload: InteractionReplyOptions): Promise<void> {
    return this.queued(async () => {
      if (this.placeholder) {
        // Its visibility was set when it was deferred, and can't be sent again.
        const { flags, ...rest } = payload;
        await this.interaction.editReply({
          ...rest,
          ...(hasComponentsV2(flags) ? { flags: V2 } : {}),
        } as InteractionEditReplyOptions);
        this.placeholder = false;
        return;
      }
      const full = this.withVisibility(payload);
      if (this.acknowledged) await this.interaction.followUp(full);
      else await this.interaction.reply(full);
    });
  }

  /** Changes the message the button, select or modal belongs to. */
  update(payload: InteractionUpdateOptions): Promise<void> {
    return this.queued(async () => {
      const onMessage = this.onMessage();
      if (!onMessage) throw new Error('There is no message to update');
      if (this.acknowledged) await onMessage.editReply(payload as InteractionEditReplyOptions);
      else await onMessage.update(payload);
    });
  }

  /** Takes away the message a button belongs to, which must be one only the person sees. */
  dismiss(): Promise<void> {
    return this.queued(async () => {
      const onMessage = this.onMessage();
      if (!onMessage) throw new Error('There is no message to take away');
      if (!this.acknowledged) await onMessage.deferUpdate();
      await onMessage.deleteReply();
    });
  }

  private onMessage() {
    const i = this.interaction;
    if (i.isMessageComponent()) return i;
    return i.isModalSubmit() && i.isFromMessage() ? i : undefined;
  }

  private withVisibility(payload: InteractionReplyOptions): InteractionReplyOptions {
    if (this.isPublic) return payload;
    const flags = MessageFlags.Ephemeral | (hasComponentsV2(payload.flags) ? V2 : 0);
    return { ...payload, flags };
  }

  private queued(fn: () => Promise<void>): Promise<void> {
    const run = this.tail.then(fn);
    this.tail = run.catch(() => undefined);
    return run;
  }
}
