import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, resolveSecretFiles } from '../src/config.js';
import { tmpDir } from './helpers.js';

const TOKEN = 'a'.repeat(64);

function secretFile(content: string): string {
  const file = path.join(tmpDir('kb-secret-'), 'token');
  fs.writeFileSync(file, content);
  return file;
}

describe('secrets from files (*_FILE)', () => {
  it('reads MCP_TOKEN from a file and removes the trailing newline', () => {
    const config = loadConfig({ KB_DATA_DIR: tmpDir(), MCP_TOKEN_FILE: secretFile(`${TOKEN}\n`) });
    expect(config.server.token).toBe(TOKEN);
  });

  it('reads API keys from files', () => {
    const config = loadConfig({
      KB_DATA_DIR: tmpDir(),
      OPENALEX_API_KEY_FILE: secretFile('oa-nokkel\r\n'),
      SEMANTIC_SCHOLAR_API_KEY_FILE: secretFile('s2-nokkel'),
    });
    expect(config.openalexApiKey).toBe('oa-nokkel');
    expect(config.semanticScholarApiKey).toBe('s2-nokkel');
  });

  it('the environment variable works as before without _FILE', () => {
    expect(loadConfig({ KB_DATA_DIR: tmpDir(), MCP_TOKEN: TOKEN }).server.token).toBe(TOKEN);
  });

  it('refuses when both the variable and _FILE are set', () => {
    expect(() => resolveSecretFiles({ MCP_TOKEN: TOKEN, MCP_TOKEN_FILE: secretFile(TOKEN) })).toThrow(
      /Both MCP_TOKEN and MCP_TOKEN_FILE/,
    );
  });

  it('gives a clear error when the file is missing, without showing contents', () => {
    expect(() => resolveSecretFiles({ MCP_TOKEN_FILE: '/finnes/ikke' })).toThrow(/MCP_TOKEN_FILE \(\/finnes\/ikke\): ENOENT/);
  });

  it('refuses an empty file', () => {
    expect(() => resolveSecretFiles({ MCP_TOKEN_FILE: secretFile('\n') })).toThrow(/is empty/);
  });

  it('does not show the contents in error messages', () => {
    const readFile = () => {
      throw Object.assign(new Error(`hemmelig ${TOKEN}`), { code: 'EACCES' });
    };
    expect(() => resolveSecretFiles({ MCP_TOKEN_FILE: '/run/secrets/x' }, readFile)).toThrow(/EACCES$/);
  });
});
