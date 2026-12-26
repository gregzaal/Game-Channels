/** Fake interactions, run through the real router and queue. */
import { MessageFlags, type Interaction, type ModalBuilder } from 'discord.js';
import { InteractionRouter, type Feature } from '../interactions/router.js';
import { GuildDispatcher } from '../runtime/dispatcher.js';
import { fakeLogger } from '../runtime/testUtils.js';

export const GUILD = '100000000000000001';
export const USER = '200000000000000001';

export type Kind = 'button' | 'select' | 'modal' | 'command';

export interface FakeOptions {
  userId?: string;
  /** For a select menu. */
  values?: string[];
  /** For a modal submission. */
  fields?: Record<string, { value?: unknown; values?: unknown[] }>;
  /** Whether the message pressed on is one only this person sees. */
  ephemeral?: boolean;
  permissions?: bigint;
  roleIds?: string[];
}

export interface Sent {
  how: string;
  payload: unknown;
}

export function fakeInteraction(kind: Kind, id: string, options: FakeOptions = {}) {
  const sent: Sent[] = [];
  const shown: ModalBuilder[] = [];
  const i: Record<string, unknown> = {
    guildId: GUILD,
    locale: 'en-GB',
    commandName: id,
    customId: id,
    user: { id: options.userId ?? USER },
    deferred: false,
    replied: false,
    values: options.values ?? [],
    fields: { fields: new Map(Object.entries(options.fields ?? {})) },
    message: { flags: { has: (f: number) => !!options.ephemeral && f === MessageFlags.Ephemeral } },
    memberPermissions: { has: (p: bigint) => ((options.permissions ?? 0n) & p) === p },
    member: { roles: options.roleIds ?? [] },
    isAutocomplete: () => false,
    isChatInputCommand: () => kind === 'command',
    isMessageComponent: () => kind === 'button' || kind === 'select',
    isModalSubmit: () => kind === 'modal',
    isButton: () => kind === 'button',
    isMenuActionItem: () => false,
    isAnySelectMenu: () => kind === 'select',
    isStringSelectMenu: () => kind === 'select',
    isFromMessage: () => true,
  };
  const first = (how: string, flag: 'deferred' | 'replied') => async (payload?: unknown) => {
    if (i.deferred || i.replied) throw new Error('already acknowledged');
    i[flag] = true;
    sent.push({ how, payload });
  };
  Object.assign(i, {
    reply: first('reply', 'replied'),
    update: first('update', 'replied'),
    deferReply: first('deferReply', 'deferred'),
    deferUpdate: first('deferUpdate', 'deferred'),
    editReply: async (payload: unknown) => void sent.push({ how: 'editReply', payload }),
    followUp: async (payload: unknown) => void sent.push({ how: 'followUp', payload }),
    deleteReply: async () => void sent.push({ how: 'deleteReply', payload: undefined }),
    showModal: async (modal: ModalBuilder) => {
      await first('showModal', 'replied')();
      shown.push(modal);
    },
  });
  return {
    interaction: i as unknown as Interaction,
    sent,
    shown,
    /** Everything said, as one string to search. */
    said: () => JSON.stringify(sent.map((s) => s.payload)),
    how: () => sent.map((s) => s.how),
  };
}

export function testRouter(features: Feature[], isAllowed?: (guildId: string) => Promise<boolean>) {
  const dispatcher = new GuildDispatcher({ logger: fakeLogger() });
  const router = new InteractionRouter({
    dispatcher,
    logger: fakeLogger(),
    ...(isAllowed ? { isAllowed } : {}),
  });
  features.forEach((f) => router.register(f));
  const run = async (kind: Kind, id: string, options?: FakeOptions) => {
    const fake = fakeInteraction(kind, id, options);
    await router.handle(fake.interaction);
    return fake;
  };
  return { router, dispatcher, run };
}
