import { markdownGameName, truncate } from './names.js';

/** People named in one message before "and 6 others". */
export const MAX_WELCOMED_NAMES = 10;

/** Discord's limits on one message: ordinary content, and all text in a components message. */
export const MAX_MESSAGE_CONTENT = 2000;
export const MAX_COMPONENTS_TEXT = 4000;

export interface WelcomeInput {
  /** The server's text, with `{user}` and `{game}`. */
  text: string;
  /** A clean name, from `cleanGameName`. */
  gameName: string;
  /** Everyone in this batch, in the order they arrived. */
  userIds: readonly string[];
  /** False sends it without a notification. */
  ping: boolean;
  maxLength?: number;
}

export interface WelcomeMessage {
  content: string;
  /**
   * Send exactly this. It names the people the text mentions through `{user}` and turns
   * everything else off, so whatever an admin types can't notify a role, everyone, or a
   * person who isn't being welcomed.
   */
  allowedMentions: { parse: []; users: string[]; roles: []; repliedUser: false };
  /** Whether to set the message's "suppress notifications" flag. */
  silent: boolean;
}

/** "A", "A and B", "A, B and C", or ten names "and 6 others". */
function joinNames(names: readonly string[], others: number): string {
  if (names.length === 0) return others === 1 ? '1 person' : `${others} people`;
  if (others > 0) return `${names.join(', ')} and ${others} ${others === 1 ? 'other' : 'others'}`;
  if (names.length === 1) return names[0]!;
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`;
}

/**
 * Renders a welcome for one batch of people, or null when nobody is left to welcome.
 *
 * A text can repeat `{user}` many times, so when the result is too long fewer people are
 * named, and only then is the text itself cut.
 */
export function renderWelcome(input: WelcomeInput): WelcomeMessage | null {
  const people = [...new Set(input.userIds)];
  if (people.length === 0) return null;
  const maxLength = input.maxLength ?? MAX_MESSAGE_CONTENT;
  const game = markdownGameName(input.gameName);

  // Both placeholders in one pass, so a game called "{user}" stays a game.
  const render = (named: number): string =>
    input.text.replace(/\{(user|game)\}/giu, (_, key: string) =>
      key.toLowerCase() === 'game'
        ? game
        : joinNames(
            people.slice(0, named).map((id) => `<@${id}>`),
            people.length - named,
          ),
    );

  let named = Math.min(people.length, MAX_WELCOMED_NAMES);
  let content = render(named);
  while (content.length > maxLength && named > 0) content = render(--named);
  content = truncate(content, maxLength, '…');

  const mentionsPeople = /\{user\}/iu.test(input.text);
  return {
    content,
    allowedMentions: {
      parse: [],
      users: mentionsPeople ? people.slice(0, named) : [],
      roles: [],
      repliedUser: false,
    },
    silent: !input.ping,
  };
}
