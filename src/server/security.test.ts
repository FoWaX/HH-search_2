import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  isAllowedMutationOrigin,
  isForbiddenDataPath,
  resolveServerHost,
} from './security';

test('Item 4 & Item 14: package.json avoids conflicting esbuild ^0.25.0 and uses cross-platform start script', () => {
  const pkgPath = path.resolve(process.cwd(), 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };

  // esbuild ^0.25.0 conflicted with vite 8 peerOptional esbuild ^0.27.0 || ^0.28.0
  assert.equal(pkg.devDependencies?.esbuild, undefined);
  assert.equal(pkg.dependencies?.esbuild, undefined);

  // npm start must not rely on raw `node server.ts` or Unix-only VAR=val syntax
  assert.equal(pkg.scripts?.start, 'tsx server.ts --prod');
});

test('Item 5: resolveServerHost defaults strictly to 127.0.0.1 and honors HOST override', () => {
  assert.equal(resolveServerHost(undefined), '127.0.0.1');
  assert.equal(resolveServerHost(''), '127.0.0.1');
  assert.equal(resolveServerHost('   '), '127.0.0.1');
  assert.equal(resolveServerHost('0.0.0.0'), '0.0.0.0');
  assert.equal(resolveServerHost('192.168.1.10'), '192.168.1.10');
});

test('Item 5: isForbiddenDataPath blocks direct, encoded, traversal, and Vite /@fs access to data/', () => {
  assert.equal(isForbiddenDataPath('/data'), true);
  assert.equal(isForbiddenDataPath('/data/workspace.json'), true);
  assert.equal(isForbiddenDataPath('/data/activity.log.jsonl?raw=1'), true);
  assert.equal(isForbiddenDataPath('/%64ata/workspace.json'), true);
  assert.equal(isForbiddenDataPath('/public/../data/ai-cache.json'), true);
  assert.equal(isForbiddenDataPath('/@fs/app/applet/data/workspace.json'), true);
  assert.equal(isForbiddenDataPath('/@fs/C:/proj/data/workspace.json'), true);

  // Normal app paths must remain allowed
  assert.equal(isForbiddenDataPath('/'), false);
  assert.equal(isForbiddenDataPath('/api/workspace'), false);
  assert.equal(isForbiddenDataPath('/src/App.tsx'), false);
  assert.equal(isForbiddenDataPath('/assets/logo.png'), false);
});

test('Item 5: isAllowedMutationOrigin blocks mutating requests from foreign Origin while allowing same-origin and safe methods', () => {
  // Foreign Origin on POST / PUT / PATCH / DELETE -> rejected
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal(
      isAllowedMutationOrigin({
        method,
        origin: 'https://evil.example',
        host: '127.0.0.1:3000',
      }),
      false,
      `Expected foreign ${method} to be rejected`,
    );
  }

  // Opaque null origin on POST -> rejected
  assert.equal(
    isAllowedMutationOrigin({
      method: 'POST',
      origin: 'null',
      host: '127.0.0.1:3000',
    }),
    false,
  );

  // Same-origin loopback (127.0.0.1 <-> localhost on same port) -> allowed
  assert.equal(
    isAllowedMutationOrigin({
      method: 'POST',
      origin: 'http://localhost:3000',
      host: '127.0.0.1:3000',
    }),
    true,
  );

  // Different port on localhost -> rejected
  assert.equal(
    isAllowedMutationOrigin({
      method: 'POST',
      origin: 'http://localhost:9999',
      host: '127.0.0.1:3000',
    }),
    false,
  );

  // Reverse-proxy X-Forwarded-Host match -> allowed
  assert.equal(
    isAllowedMutationOrigin({
      method: 'DELETE',
      origin: 'https://preview.example.run.app',
      host: '127.0.0.1:3000',
      forwardedHost: 'preview.example.run.app',
    }),
    true,
  );

  // Safe GET requests and requests without Origin header -> allowed
  assert.equal(
    isAllowedMutationOrigin({
      method: 'GET',
      origin: 'https://evil.example',
      host: '127.0.0.1:3000',
    }),
    true,
  );
  assert.equal(
    isAllowedMutationOrigin({
      method: 'POST',
      origin: undefined,
      host: '127.0.0.1:3000',
    }),
    true,
  );
});
