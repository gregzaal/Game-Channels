import type { Message } from 'discord.js';

export type Shown = Pick<Message, 'components'>;

/** Calls `visit` with every component of a message, at any depth. */
export function eachComponent(message: Shown, visit: (node: object) => void): void {
  const walk = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    visit(node);
    if ('components' in node && Array.isArray(node.components)) node.components.forEach(walk);
    if ('accessory' in node) walk(node.accessory);
  };
  for (const component of message.components) walk(component.toJSON());
}
