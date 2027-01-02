import path from 'path';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
import {
  encodeIdempotencyRecordId,
  parseIdempotencyRecordId,
} from '../../src/api/middleware/idempotency-record-id';

test('Node and Worker idempotency record ID helpers encode and parse identically', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  const fingerprint = 'a'.repeat(64);
  const encoded = encodeIdempotencyRecordId(id, fingerprint);
  expect(encoded).toBe(id + ':' + fingerprint);
  expect(parseIdempotencyRecordId(encoded)).toEqual({ id, fingerprint });
  expect(parseIdempotencyRecordId(id)).toEqual({ id, fingerprint: null });
  expect(parseIdempotencyRecordId(id + ':')).toEqual({ id, fingerprint: null });

  const root = path.resolve(__dirname, '../..');
  const url = pathToFileURL(path.join(root, 'cloudflare/idempotency-record-id.js')).href;
  const script = [
    'const h = await import(process.argv[1]);',
    'const encoded = h.encodeIdempotencyRecordId(process.argv[2], process.argv[3]);',
    'process.stdout.write(JSON.stringify({ encoded, parsed: h.parseIdempotencyRecordId(encoded), legacy: h.parseIdempotencyRecordId(process.argv[2]), empty: h.parseIdempotencyRecordId(process.argv[2] + ":") }));',
  ].join('\n');
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script, url, id, fingerprint], {
    cwd: root,
    encoding: 'utf8',
  });
  expect(JSON.parse(raw)).toEqual({
    encoded,
    parsed: parseIdempotencyRecordId(encoded),
    legacy: parseIdempotencyRecordId(id),
    empty: parseIdempotencyRecordId(id + ':'),
  });
});
