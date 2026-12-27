import { describe, expect, it } from 'vitest';
import { categoryModal, orderModal, parseCategory, parseOrder } from '../modals/order.js';
import {
  checkMessage,
  checkModal,
  COUNTS,
  fields,
  HOSTILE,
  list,
  longName,
  snowflake,
} from '../testUtils.js';
import { keptView, movedView, offerView, orderPreviewView } from './order.js';
import { nearlyFullView } from './updates.js';

const channels = (n: number, from = 0) =>
  list(n, (i) => ({ id: snowflake(from + i), name: i ? longName(i) : HOSTILE }));
const textOf = (view: Parameters<typeof checkMessage>[0]) => JSON.stringify(checkMessage(view));

describe('the card about moved channels', () => {
  it('says what one, some and most of a category get', () => {
    const card = (count: number, total: number, swapped = false) =>
      textOf(
        movedView({
          updateId: 1,
          moved: [{ category: 'Games', channels: channels(count), total }],
          swapped,
          arrivals: [],
        }),
      );
    expect(card(1, 40)).toContain('### A channel was moved by hand');
    expect(card(3, 40)).toContain('### 3 channels were moved by hand');
    expect(card(2, 40, true)).toContain('changed places, both are kept.');
    expect(card(31, 47)).toContain('31 of 47 channels are in a new place.');
  });

  it('has a second form for channels in another category', () => {
    const arrivals = [{ category: 'Strategy', channels: channels(6) }];
    const alone = textOf(movedView({ updateId: 1, moved: [], swapped: false, arrivals }));
    expect(alone).toContain(
      '### 6 channels are in another category now\\nThey stay in **Strategy**, and the bot sorts them there.',
    );
    expect(alone).toContain('Got it');
    const moved = [{ category: 'Games', channels: channels(1, 50), total: 9 }];
    const both = textOf(movedView({ updateId: 1, moved, swapped: false, arrivals }));
    expect(both).toContain('A channel was moved by hand');
    expect(both).toContain('Keep their places too');
  });

  it.each(COUNTS)('fits with %i channels in many categories', (n) => {
    const some = list(Math.min(n, 30) || 1, (i) => ({
      category: longName(i),
      channels: channels(Math.max(1, Math.ceil(n / 30)), i * 100),
      total: 50,
    }));
    checkMessage(movedView({ updateId: 1, moved: some, swapped: true, arrivals: some }));
  });
});

describe('the preview', () => {
  it('shows how far each channel goes', () => {
    const [a, b, c] = channels(3);
    const json = textOf(
      orderPreviewView({
        by: 'active',
        counting: true,
        categories: [
          {
            id: snowflake(90),
            name: 'Games',
            sorted: true,
            channels: [
              { ...c!, up: 2, kept: false },
              { ...a!, up: -1, kept: false },
              { ...b!, up: 0, kept: true },
            ],
          },
        ],
      }),
    );
    expect(json).toContain('2 channels would move');
    expect(json).toContain(`1. <#${c!.id}> ⬆️ 2`);
    expect(json).toContain(`3. <#${b!.id}> 📌`);
  });

  it.each(COUNTS)('fits with %i channels', (n) => {
    const categories = list(Math.ceil(n / 50), (i) => ({
      id: snowflake(5000 + i),
      name: longName(i),
      sorted: i % 3 !== 0,
      channels: channels(50, i * 100).map((c, j) => ({ ...c, up: j - 25, kept: j % 7 === 0 })),
    }));
    checkMessage(orderPreviewView({ by: 'name', counting: false, categories }));
  });
});

it.each(COUNTS)('lists %i channels that are kept in place', (n) => {
  checkMessage(keptView(channels(n)));
});

it('renders the offer and the card about a full category', () => {
  checkMessage(offerView({ updateId: 1 }));
  const input = { updateId: 1, name: longName(1), channels: 45, capacity: 50, next: longName(2) };
  checkMessage(nearlyFullView({ ...input, moves: true }));
  expect(textOf(nearlyFullView({ ...input, moves: false }))).not.toContain('quietest');
});

describe('the forms', () => {
  it('fit, and read back what was chosen', () => {
    const categories = list(25, (i) => ({ id: snowflake(i), name: longName(i), sorted: i > 2 }));
    checkModal(orderModal({ by: 'active', categories }));
    checkModal(orderModal({ by: 'hand', categories: [] }));
    checkModal(categoryModal(null));
    checkModal(categoryModal({ id: snowflake(1) }));
    expect(
      parseOrder(fields({ by: { values: ['name'] }, categories: { values: [snowflake(1)] } })),
    ).toEqual({ ok: true, value: { by: 'name', sorted: [snowflake(1)] } });
    expect(parseOrder(fields({ by: { values: ['hand'] } }))).toEqual({
      ok: true,
      value: { by: 'hand', sorted: null },
    });
    expect(parseOrder(fields({ by: { values: ['newest'] } })).ok).toBe(false);
    expect(parseCategory(fields({ category: { values: [] } }))).toEqual({
      ok: true,
      value: { categoryId: null },
    });
  });
});
