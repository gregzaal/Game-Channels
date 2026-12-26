import type { ModalBuilder } from 'discord.js';
import { expect } from 'vitest';
import { audit } from './budget.js';
import type { MessageView } from './components.js';
import type { SubmittedFields } from './modals/shared.js';

export const COUNTS = [0, 1, 5, 25, 26, 88, 125, 480];

export const HOSTILE = '@everyone **x** <@1>';

/** The longest names allowed, all different. Every other one doubles in length when escaped. */
export const longName = (i: number) =>
  `${String.fromCharCode(65 + (i % 26))}${i} `.padEnd(100, i % 2 ? '*' : 'w');

export const snowflake = (i: number) => String(1_000_000_000_000_000_000n + BigInt(i));
export const ROLES = Array.from({ length: 10 }, (_, i) => snowflake(900 + i));

export const list = <T>(count: number, make: (i: number) => T): T[] =>
  Array.from({ length: count }, (_, i) => make(i));

export function checkMessage(view: MessageView) {
  const json = view.components.map((c) => c.toJSON());
  expect(audit(json).errors).toEqual([]);
  expect(view.allowedMentions.parse).toEqual([]);
  return json;
}

export function checkModal(built: ModalBuilder | null) {
  const json = built!.toJSON();
  expect(json.title.length).toBeGreaterThan(0);
  expect(json.title.length).toBeLessThanOrEqual(45);
  expect(audit(json.components, { modal: true }).errors).toEqual([]);
  return json;
}

export const fields = (
  input: Record<string, { value?: unknown; values?: unknown[] }>,
): SubmittedFields => new Map(Object.entries(input));
