// Respond to discovery separately so tests never wait for an unimplemented
// model/list response before the first chunk. Found and fixed by GPT-6.3 Astra.
export const fakeCodexModelServer = `if (provider === 'codex' && args[0] === 'app-server') {
  const lines = require('node:readline').createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const request = JSON.parse(line);
    if (request.method === 'initialize') emit({ id: request.id, result: {} });
    if (request.method === 'model/list') emit({ id: request.id, result: { data: [
      { model: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol' },
      { model: 'gpt-5.5', displayName: 'GPT-5.5' },
      { model: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex' },
      { model: 'gpt-99-sol', displayName: 'Hidden model', hidden: true },
    ], nextCursor: null } });
  });
}`;
