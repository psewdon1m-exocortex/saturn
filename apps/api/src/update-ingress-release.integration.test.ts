import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { z } from 'zod';

const manifest = process.env.INCREMENTAL_INGRESS_MANIFEST;

it.skipIf(!manifest)('qualifies saved update archives through actual two-hop Nginx with bounded routes and no replay', () => {
  if (!manifest) throw new Error('Explicit owned Nginx fixture is required');
  const input = z.object({ directory: z.string().min(1), dockerDirectory: z.string().optional() })
    .parse(JSON.parse(fs.readFileSync(manifest, 'utf8')) as unknown);
  const env = { ...process.env, NETWORK_CHAIN_FIXTURE: manifest,
    PATH: [input.dockerDirectory, process.env.PATH].filter(Boolean).join(path.delimiter) };
  const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap',
    fileURLToPath(new URL('../../../infra/production/nginx-ingress.test.mjs', import.meta.url)),
    fileURLToPath(new URL('../../../infra/production/network-chain.integration.test.mjs', import.meta.url))],
  { env, encoding: 'utf8', timeout: 150_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  expect(child.error, child.stderr).toBeUndefined();
  fs.writeFileSync(path.join(input.directory, 'current-source-node-tests.tap'), child.stdout);
  fs.writeFileSync(path.join(input.directory, 'current-source-node-tests.stderr'), child.stderr);
  expect(child.status, child.stdout + child.stderr).toBe(0);
  expect(child.stdout).toMatch(/^# fail 0$/m);
  expect(child.stdout).toMatch(/^# skipped 0$/m);
  expect(child.stdout).toContain('N14 real two-hop current-template ingress');
  expect(child.stdout).toContain('only saved-backup install and rollback accept the 128 MiB update archive');
}, 160_000);
