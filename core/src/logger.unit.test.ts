import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';

const MEMBER = '200000000000000001';
const CHANNEL = '300000000000000001';

/** Shaped like discord.js's `DiscordAPIError`, which core doesn't depend on. */
const refusal = (url: string): Error =>
  Object.assign(new Error(`Unknown member ${MEMBER}`), {
    code: 50013,
    status: 403,
    method: 'PUT',
    url: `https://discord.com/api/v10${url}`,
    rawError: { message: 'Missing Permissions' },
    requestBody: { json: { name: 'Secret game', permission_overwrites: [{ id: MEMBER }] } },
  });

function logged(fields: object): string {
  const lines: string[] = [];
  createLogger({}, { write: (line) => void lines.push(line) }).warn(fields, 'it failed');
  expect(lines).toHaveLength(1);
  return lines[0]!;
}

describe('errors in the log', () => {
  it.each(['err', 'saveErr'])('leave out who and what a request was about, as %s', (key) => {
    const line = logged({ [key]: refusal(`/channels/${CHANNEL}/permissions/${MEMBER}`) });
    expect(line).not.toContain(MEMBER);
    expect(line).not.toContain('Secret game');
    expect(JSON.parse(line)[key]).toMatchObject({
      code: 50013,
      status: 403,
      path: `/channels/${CHANNEL}/permissions/:id`,
    });
  });

  it('leave out the token that answers an interaction', () => {
    const line = logged({ err: refusal(`/webhooks/${CHANNEL}/a-token/messages/@original`) });
    expect(line).not.toContain('a-token');
  });

  it('leave out the row Postgres quotes, also in a cause', () => {
    const cause = Object.assign(new Error('duplicate key'), {
      code: '23505',
      detail: `Key (user_id)=(${MEMBER}) already exists.`,
    });
    const line = logged({ err: new Error('could not save', { cause }) });
    expect(line).not.toContain(MEMBER);
    expect(JSON.parse(line).err.cause.code).toBe('23505');
  });
});
