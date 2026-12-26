import {
  ACCENT,
  button,
  container,
  message,
  row,
  separator,
  text,
  type MessageView,
} from '../components.js';
import { ids } from '../ids.js';
import { roleList, user } from '../text.js';
import { fillWelcome } from './members.js';

export interface WelcomeState {
  enabled: boolean;
  ping: boolean;
  text: string;
  roleIds: string[];
}

const OFF = 'Off. People are added without a message.';
const only = (roleIds: string[]): string =>
  roleIds.length ? ` Only for people with ${roleList(roleIds)}.` : '';

/** The same for /setup, which leaves the rest to the command. */
export function welcomeLine({ enabled, ping, roleIds }: Omit<WelcomeState, 'text'>): string {
  if (!enabled) return OFF;
  return `On, ${ping ? 'with' : 'without'} a ping.${only(roleIds)} Customize with /welcome-message.`;
}

/** One or two sentences on what the welcome message does now. */
export function welcomeSummary({ enabled, ping, roleIds }: Omit<WelcomeState, 'text'>): string {
  if (!enabled) return OFF;
  const how = `Posted in the game's channel, ${ping ? 'with' : 'without'} a ping.`;
  return `On. ${how}${only(roleIds)}`;
}

export interface WelcomeCardInput {
  welcome: WelcomeState;
  /** Whoever is looking, shown in the preview. */
  userId: string;
  sampleGame?: string;
}

/** The answer to /welcome-message. */
export function welcomeCardView({
  welcome,
  userId,
  sampleGame = 'Minecraft',
}: WelcomeCardInput): MessageView {
  const head = `## Welcome message\n${welcomeSummary(welcome)}`;
  const preview = `**Preview**\n${fillWelcome(welcome.text, user(userId), sampleGame)}`;
  const room = 4000 - head.length;
  return message([
    container(
      ACCENT,
      text(head),
      separator(),
      text(
        preview.length > room ? `${preview.slice(0, room - 1).replace(/<[^>]*$/, '')}…` : preview,
      ),
      separator(),
      row(
        button(
          ids.setup.welcome(!welcome.enabled),
          welcome.enabled ? 'Turn off' : 'Turn on',
          welcome.enabled ? 'secondary' : 'primary',
        ),
        button(ids.setup.customize(), 'Customize'),
      ),
    ),
  ]);
}
