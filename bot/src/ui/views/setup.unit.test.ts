import { describe, expect, it } from 'vitest';
import { COUNTS, HOSTILE, ROLES, checkMessage, list, longName, snowflake } from '../testUtils.js';
import {
  dashboardView,
  helloView,
  setupPreviewView,
  setupStartView,
  setupWorkingView,
  type SetupSettings,
} from './setup.js';
import { welcomeCardView, welcomeLine } from './welcomeMessage.js';

const links = { docsUrl: 'https://example.com/docs', supportUrl: 'https://example.com/support' };
const settings: SetupSettings = {
  createMode: 'auto',
  threshold: 4,
  updatesChannelId: snowflake(1),
  autoJoin: true,
  trackRoleIds: ROLES,
  quietDays: 60,
  introText: null,
  welcome: { enabled: true, ping: false, roleIds: ROLES },
  channelOrder: 'active',
};

describe('setup views', () => {
  it('renders the greeting, start, progress and welcome card', () => {
    checkMessage(helloView(links));
    checkMessage(setupWorkingView({ done: 3, total: 50 }));
    for (const plain of [false, true]) {
      for (const createMode of ['auto', 'ask', 'manual'] as const) {
        checkMessage(setupStartView({ settings: { ...settings, createMode }, links }, { plain }));
      }
    }
    checkMessage(setupStartView({ settings, links, missingPermissions: ['Manage Roles'] }));
    for (const enabled of [true, false]) {
      checkMessage(
        welcomeCardView({
          welcome: { enabled, ping: true, text: '{game}'.repeat(83), roleIds: ROLES },
          userId: snowflake(2),
          sampleGame: longName(1),
        }),
      );
    }
  });

  it('says what the welcome message does, and where to change it', () => {
    expect(welcomeLine({ enabled: true, ping: false, roleIds: [] })).toBe(
      'On, without a ping. Customize with /welcome-message.',
    );
    expect(welcomeLine({ enabled: true, ping: true, roleIds: [ROLES[0]!] })).toBe(
      `On, with a ping. Only for people with <@&${ROLES[0]}>. Customize with /welcome-message.`,
    );
  });

  it('keeps the welcome button next to its text, so only one row has the main buttons', () => {
    const json = JSON.stringify(checkMessage(setupStartView({ settings, links })));
    expect(json).not.toContain('"Customize"');
    expect(json.match(/"type":1,/g)).toHaveLength(1);
  });

  it.each(COUNTS)('renders the preview with %i games', (n) => {
    const games = list(n, (i) => ({ id: i + 1, name: longName(i), ticked: true, players: 5 }));
    checkMessage(setupPreviewView({ threshold: 4, now: games, common: games }));
  });

  it.each(COUNTS)('renders the dashboard with %i games', (n) => {
    for (const plain of [false, true]) {
      checkMessage(
        dashboardView(
          {
            settings,
            links,
            paused: plain,
            games: list(n, (i) => ({
              id: i + 1,
              name: i ? longName(i) : HOSTILE,
              channelId: snowflake(i),
              members: 900,
              week: 900,
            })),
            space: {
              channels: 500,
              roles: 250,
              categories: list(Math.ceil(n / 25), (i) => ({ name: longName(i), games: 50 })),
              archived: n,
              threads: n,
            },
            order: {
              started: true,
              kept: list(n, (i) => ({ id: snowflake(i), name: longName(i) })),
              newGames: { id: snowflake(7), name: longName(7) },
            },
            ignored: list(n, longName),
            planLine: 'Free trial, 312 days left.',
            open: 'space',
            missingPermissions: list(10, () => 'Send Messages in Threads'),
            creating: 50,
            directoryOff: true,
            managing: true,
          },
          { plain },
        ),
      );
    }
  });
});
