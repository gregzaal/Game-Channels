import { describe, expect, it } from 'vitest';
import { COUNTS, HOSTILE, checkMessage, list, longName, snowflake } from '../testUtils.js';
import { manageDoneView, manageGameView } from './manageGame.js';
import { noteCopy, noteView, quietReportView, suggestDoneView, suggestView } from './updates.js';

describe('updates and manage views', () => {
  it('renders the ask-first card, its outcome and notes', () => {
    for (const plain of [false, true]) {
      for (const name of [longName(1), HOSTILE]) {
        const json = checkMessage(suggestView({ updateId: 1, name, week: 4 }, { plain }));
        expect(JSON.stringify(json)).not.toContain('@everyone');
      }
    }
    checkMessage(suggestDoneView({ updateId: 1, text: 'Done.', undo: true, manageGameId: 2 }));
    checkMessage(suggestDoneView({ updateId: 1, text: 'Done.' }));
    checkMessage(noteView({ text: noteCopy.alreadyBack(longName(1)) }));
    checkMessage(
      noteView({
        text: noteCopy.newCategory(snowflake(1), 4, 'Games 2'),
        manageGameId: 1,
        seeSpace: true,
      }),
    );
    checkMessage(manageDoneView({ text: 'Done.', undoGameId: 1 }));
  });

  it.each(COUNTS)('renders the quiet report and a game panel at %i', (n) => {
    const games = list(n, (i) => ({ id: i + 1, name: longName(i), idleDays: 61 }));
    checkMessage(
      quietReportView({
        updateId: 1,
        days: 60,
        archived: games,
        removed: games.map((g) => ({ ...g, id: g.id + 1000 })),
        backIds: games.slice(0, n / 2).map((g) => g.id),
        more: n,
      }),
    );
    for (const plain of [false, true]) {
      checkMessage(
        manageGameView(
          {
            game: {
              id: 1,
              name: longName(1),
              channelId: snowflake(1),
              archived: plain && n % 2 === 0,
              members: n,
              week: n,
              matchNames: list(n || 1, longName),
              place: n % 2 ? 'kept' : 'sorted',
              ...(n > 90 ? { roleId: snowflake(2) } : {}),
            },
            launcherOf: { name: HOSTILE },
          },
          { plain },
        ),
      );
    }
  });
});
