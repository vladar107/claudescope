import { beforeEach, describe, it, vi } from 'vitest';
import { anthropicKey, githubToken } from '../../shared/test/fake-secrets.js';
import { changing, file, grow, prompt, put, tryEveryWrite, useScanWorlds, writeTwoSessions } from './secret-scan-fixture.js';

vi.setConfig({ testTimeout: 600_000 });
useScanWorlds();
beforeEach(writeTwoSessions);

describe('a pass that stops at any write', () => {
  it('when it reads added lines', () => tryEveryWrite(changing(() => grow(file('a'), prompt('a', 'a-3', anthropicKey())))));

  it('when it reads a transcript that was written anew', () =>
    tryEveryWrite(changing(() => put(file('a'), [prompt('a', 'a-1', anthropicKey()), prompt('a', 'a-9', githubToken(5))]))));
});
