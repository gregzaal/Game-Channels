import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';

const baseEnv = {
  DISCORD_TOKEN: 'token',
  CLIENT_ID: 'client',
  DATABASE_URL: 'postgres://localhost/game_channels',
};

describe('loadConfig', () => {
  it('loads valid config with defaults', () => {
    const config = loadConfig(baseEnv);
    expect(config.discordToken).toBe('token');
    // Self-host is the default; the hosted service opts out explicitly.
    expect(config.selfHosted).toBe(true);
    expect(config.totalShards).toBe(1);
    expect(config.httpPort).toBe(8080);
    expect(config.logLevel).toBe('info');
  });

  it('parses booleanish SELF_HOSTED values', () => {
    // Hosted (SELF_HOSTED=false) additionally requires a diagnostics token
    // and an explicit fleet.
    const hosted = {
      ...baseEnv,
      DIAGNOSTICS_TOKEN: 'x'.repeat(32),
      FLEET: 'prod',
      ADMIN_CHANNEL_ID: '100000000000000001',
    };
    expect(loadConfig({ ...baseEnv, SELF_HOSTED: 'true' }).selfHosted).toBe(true);
    expect(loadConfig({ ...baseEnv, SELF_HOSTED: '1' }).selfHosted).toBe(true);
    expect(loadConfig({ ...baseEnv, SELF_HOSTED: 'yes' }).selfHosted).toBe(true);
    expect(loadConfig({ ...hosted, SELF_HOSTED: 'false' }).selfHosted).toBe(false);
    expect(loadConfig({ ...hosted, SELF_HOSTED: 'off' }).selfHosted).toBe(false);
  });

  /**
   * Fail fast rather than fail open: a hosted instance must not be able to boot
   * without a token, and self-host must stay zero-config.
   */
  describe('diagnostics token', () => {
    it('is required when SELF_HOSTED=false', () => {
      expect(() => loadConfig({ ...baseEnv, SELF_HOSTED: 'false' })).toThrow(/DIAGNOSTICS_TOKEN/);
    });

    it('is optional on a self-host', () => {
      expect(loadConfig({ ...baseEnv, SELF_HOSTED: 'true' }).diagnosticsToken).toBeUndefined();
    });

    it('rejects a token short enough to guess', () => {
      expect(() =>
        loadConfig({ ...baseEnv, SELF_HOSTED: 'false', FLEET: 'prod', DIAGNOSTICS_TOKEN: 'short' }),
      ).toThrow();
    });

    it('accepts a long token on either deployment', () => {
      const token = 'y'.repeat(40);
      expect(
        loadConfig({
          ...baseEnv,
          SELF_HOSTED: 'false',
          FLEET: 'prod',
          ADMIN_CHANNEL_ID: '1',
          DIAGNOSTICS_TOKEN: token,
        }).diagnosticsToken,
      ).toBe(token);
      expect(
        loadConfig({ ...baseEnv, SELF_HOSTED: 'true', DIAGNOSTICS_TOKEN: token }).diagnosticsToken,
      ).toBe(token);
    });
  });

  it('coerces numeric env vars', () => {
    const config = loadConfig({ ...baseEnv, TOTAL_SHARDS: '4', HTTP_PORT: '9000' });
    expect(config.totalShards).toBe(4);
    expect(config.httpPort).toBe(9000);
  });

  it('defaults instanceId to "local" and takes an explicit one', () => {
    expect(loadConfig(baseEnv).instanceId).toBe('local');
    expect(loadConfig({ ...baseEnv, INSTANCE_ID: 'selfhost' }).instanceId).toBe('selfhost');
  });

  it('rejects a test server id that is not a snowflake', () => {
    expect(() => loadConfig({ ...baseEnv, TEST_GUILD_ID: 'my-server' })).toThrow(/snowflake/);
  });

  it.each(['', '   '])('names DISCORD_TOKEN when it is blank (%j)', (blank) => {
    expect(() => loadConfig({ ...baseEnv, DISCORD_TOKEN: blank })).toThrow(
      /DISCORD_TOKEN is required/,
    );
  });

  it('throws ConfigError listing all missing required fields', () => {
    try {
      loadConfig({});
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const issues = (err as ConfigError).issues.map((i) => i.path.join('.'));
      expect(issues).toContain('discordToken');
      expect(issues).toContain('clientId');
      expect(issues).toContain('databaseUrl');
    }
  });

  it('rejects invalid log level', () => {
    expect(() => loadConfig({ ...baseEnv, LOG_LEVEL: 'verbose' })).toThrow(ConfigError);
  });

  it('rejects non-positive shard counts', () => {
    expect(() => loadConfig({ ...baseEnv, TOTAL_SHARDS: '0' })).toThrow(ConfigError);
    const several = { ...baseEnv, TOTAL_SHARDS: '2', EXPECTED_INSTANCES: '2' };
    expect(() => loadConfig(several)).toThrow(/INSTANCE_ID/);
    expect(loadConfig({ ...several, INSTANCE_ID: 'a' }).expectedInstances).toBe(2);
  });
});

describe('fleet', () => {
  const hostedBase = {
    DISCORD_TOKEN: 'token',
    CLIENT_ID: 'client',
    DATABASE_URL: 'postgres://localhost/game_channels',
    SELF_HOSTED: 'false',
    DIAGNOSTICS_TOKEN: 'z'.repeat(32),
    ADMIN_CHANNEL_ID: '100000000000000001',
  };

  it('is required when SELF_HOSTED=false', () => {
    expect(() => loadConfig(hostedBase)).toThrow(/FLEET is required/);
  });

  it('accepts each known fleet when hosted', () => {
    expect(loadConfig({ ...hostedBase, FLEET: 'prod' }).fleet).toBe('prod');
  });

  it('refuses to boot hosted without an admin channel', () => {
    const { ADMIN_CHANNEL_ID: _omitted, ...noChannel } = hostedBase;
    expect(() => loadConfig({ ...noChannel, FLEET: 'prod' })).toThrow(/ADMIN_CHANNEL_ID/);
  });

  it('still lets a self-hoster run without one', () => {
    expect(loadConfig({ ...baseEnv, SELF_HOSTED: 'true' }).adminChannelId).toBeUndefined();
  });

  it('rejects an unknown fleet', () => {
    expect(() => loadConfig({ ...hostedBase, FLEET: 'staging' })).toThrow(ConfigError);
  });

  /** Self-host is the only fleet in its own database, so it never configures one. */
  it('defaults to prod on a self-host, with no configuration', () => {
    expect(loadConfig({ ...hostedBase, SELF_HOSTED: 'true', FLEET: undefined }).fleet).toBe('prod');
  });
});

describe('empty env vars are treated as absent', () => {
  /** Exactly what compose injects for a .env holding only the two required keys. */
  const composeEnv: NodeJS.ProcessEnv = {
    DISCORD_TOKEN: 'token',
    CLIENT_ID: 'client',
    DATABASE_URL: 'postgres://postgres:postgres@postgres:5432/game_channels',
    TEST_GUILD_ID: '',
    ADMIN_CHANNEL_ID: '',
    LOG_LEVEL: '',
    BACKUP_S3_ENDPOINT: '',
    TOTAL_SHARDS: '1',
    INSTANCE_ID: 'selfhost',
    HTTP_PORT: '8080',
    NODE_ENV: 'production',
  };

  it('boots the documented self-host command', () => {
    expect(() => loadConfig(composeEnv)).not.toThrow();
  });

  it('falls back to the declared defaults rather than the empty string', () => {
    expect(loadConfig(composeEnv).logLevel).toBe('info');
  });

  /** An empty key must not switch a feature on. */
  it('leaves an optional key undefined, not empty', () => {
    const config = loadConfig(composeEnv);
    expect(config.backup).toBeUndefined();
    expect(config.testGuildId).toBeUndefined();
  });

  /** Whitespace is the same mistake wearing a hat. */
  it('treats whitespace as absent too', () => {
    expect(loadConfig({ ...composeEnv, TEST_GUILD_ID: '   ' }).testGuildId).toBeUndefined();
  });

  /** A required key set to empty still fails, just with the clearer message. */
  it('still rejects a required key that is blank', () => {
    expect(() => loadConfig({ ...composeEnv, DISCORD_TOKEN: '' })).toThrow(
      /DISCORD_TOKEN is required/,
    );
  });
});
