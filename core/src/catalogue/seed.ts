import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** Entries in the first preview's list of common games. One select menu holds no more. */
export const MAX_COMMON_GAMES = 25;

const seedGameSchema = z
  .object({
    name: z.string().min(1),
    kind: z.enum(['game', 'app']),
    commonRank: z.number().int().min(1).max(MAX_COMMON_GAMES).optional(),
    /** Other names that mean this game. */
    names: z.array(z.string().min(1)).optional(),
    applicationIds: z.array(z.string().regex(/^\d{17,20}$/)).optional(),
  })
  .strict();

export const catalogueSeedSchema = z.object({
  version: z.number().int().positive(),
  games: z.array(seedGameSchema),
});

export type SeedGame = z.infer<typeof seedGameSchema>;
export type CatalogueSeed = z.infer<typeof catalogueSeedSchema>;

/** Two folders up from both `src/catalogue` and `dist/catalogue`. */
export const SEED_PATH = fileURLToPath(new URL('../../data/catalogue.seed.json', import.meta.url));

export async function readSeed(path = SEED_PATH): Promise<CatalogueSeed> {
  return catalogueSeedSchema.parse(JSON.parse(await readFile(path, 'utf8')));
}

/** One game per line, so that a release shows which games changed. */
export function formatSeed(seed: CatalogueSeed): string {
  const games = seed.games.map((game) => `    ${JSON.stringify(game)}`).join(',\n');
  return `{\n  "version": ${seed.version},\n  "games": [\n${games}\n  ]\n}\n`;
}
