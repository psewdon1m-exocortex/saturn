import { expect, it } from 'vitest';
import { validSyncMetadataPaths } from './sync-metadata.js';

it.each(['', '/outside', 'outside/', '../peer/file', 'a/../peer', 'a/./file', 'a//file',
  'a\\file', 'a\0file', 'a\nfile', 'a\u007ffile', 'a/%2fpeer', 'a/%2efile',
  'a/%5Cpeer', 'a/'.repeat(128)+'file', 'x'.repeat(256)])('rejects an invalid scoped metadata path %j', value => {
  expect(validSyncMetadataPaths([value])).toBe(false);
});

it('accepts bounded decoded Unicode names, preserves duplicate ordinals and enforces the batch bound', () => {
  expect(validSyncMetadataPaths(['Проект/Заметка.md', 'a b/файл %.txt', 'a/b', 'a/b'])).toBe(true);
  expect(validSyncMetadataPaths(Array.from({length:500},(_,n)=>`folder/file-${String(n)}`))).toBe(true);
  expect(validSyncMetadataPaths(Array.from({length:501},(_,n)=>`folder/file-${String(n)}`))).toBe(false);
  expect(validSyncMetadataPaths([])).toBe(false);
});
