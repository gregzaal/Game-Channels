const PREFIX = 'gc';
/** Discord's own limit. */
const MAX_LENGTH = 100;
const NAME = /^[a-z0-9-]+$/;

export interface ParsedCustomId {
  feature: string;
  action: string;
  args: string[];
}

/** Builds `gc:<feature>:<action>[:<arg>...]`. Arguments can't contain a colon. */
export function customId(feature: string, action: string, ...args: (string | number)[]): string {
  if (!NAME.test(feature) || !NAME.test(action)) {
    throw new Error(`Invalid custom ID: ${feature}:${action}`);
  }
  const parts = args.map(String);
  if (parts.some((p) => p.includes(':'))) throw new Error('A custom ID argument has a colon');
  const id = [PREFIX, feature, action, ...parts].join(':');
  if (id.length > MAX_LENGTH) throw new Error(`Custom ID is longer than ${MAX_LENGTH}: ${id}`);
  return id;
}

/** Undefined for an ID this bot didn't make. */
export function parseCustomId(id: string): ParsedCustomId | undefined {
  const [prefix, feature, action, ...args] = id.split(':');
  if (prefix !== PREFIX || !feature || !action) return undefined;
  return { feature, action, args };
}
