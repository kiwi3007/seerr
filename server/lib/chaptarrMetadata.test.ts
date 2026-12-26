import type { HardcoverBookDetails } from '@server/api/hardcover/interfaces';
import cacheManager from '@server/lib/cache';
import { getSettings, type ReadarrSettings } from '@server/lib/settings';
import axios, { type InternalAxiosRequestConfig } from 'axios';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  applyChaptarrMetadata,
  mergeChaptarrMetadata,
} from './chaptarrMetadata';

const book = {
  id: 101,
  title: 'Hardcover Title',
  description: 'Hardcover description',
  release_date: '2020-01-01',
  contributions: [
    { author: { id: 1, name: 'Famous Producer' } },
    { author: { id: 2, name: 'Actual Author' } },
  ],
} as HardcoverBookDetails;

const authorIds = (b: HardcoverBookDetails) =>
  b.contributions.map((c) => c.author.id);

describe('mergeChaptarrMetadata', () => {
  it('prefers Chaptarr and leads with its author', () => {
    const merged = mergeChaptarrMetadata(book, {
      title: 'Chaptarr Title',
      overview: 'Chaptarr overview',
      releaseDate: '2020-11-17T00:00:00Z',
      author: { foreignAuthorId: '2', authorName: 'Actual Author' },
    });

    assert.equal(merged.title, 'Chaptarr Title');
    assert.equal(merged.description, 'Chaptarr overview');
    assert.equal(merged.release_date, '2020-11-17');
    assert.deepEqual(authorIds(merged), [2, 1]);
    assert.deepEqual(authorIds(book), [1, 2], 'the cached book is untouched');
  });

  it('adds an author Hardcover does not list', () => {
    const merged = mergeChaptarrMetadata(book, {
      author: { foreignAuthorId: '3', authorName: 'Missing Author' },
    });
    assert.deepEqual(authorIds(merged), [3, 1, 2]);
  });

  it('ignores blank fields and reissue dates', () => {
    assert.deepEqual(
      mergeChaptarrMetadata(book, {
        title: ' ',
        overview: '',
        releaseDate: '2023-06-13T00:00:00Z',
        author: { foreignAuthorId: '', authorName: 'No ID' },
      }),
      book
    );
  });
});

describe('applyChaptarrMetadata', () => {
  const originalAdapter = axios.defaults.adapter;
  let calls = 0;
  const respond = (reply: () => unknown) => {
    axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      calls++;
      return {
        data: reply(),
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      };
    };
  };
  const server = {
    hostname: 'chaptarr.test',
    port: 8789,
    apiKey: 'key',
    baseUrl: '/readarr/hc/ebook',
    isDefault: true,
  } as ReadarrSettings;

  beforeEach(() => {
    calls = 0;
    cacheManager.getCache('readarr').flush();
    getSettings().readarr = [server];
  });
  afterEach(() => {
    axios.defaults.adapter = originalAdapter;
    getSettings().readarr = [];
  });

  it('looks a book up once', async () => {
    respond(() => [{ foreignBookId: '101', title: 'Chaptarr Title' }]);
    await applyChaptarrMetadata(book);
    assert.equal((await applyChaptarrMetadata(book)).title, 'Chaptarr Title');
    assert.equal(calls, 1);
  });

  it('ignores a result for a different book', async () => {
    respond(() => [{ foreignBookId: '999', title: 'Other' }]);
    assert.deepEqual(await applyChaptarrMetadata(book), book);
  });

  it('falls back to Hardcover without retrying while Chaptarr is down', async () => {
    respond(() => {
      throw new Error('down');
    });
    assert.deepEqual(await applyChaptarrMetadata(book), book);
    assert.deepEqual(await applyChaptarrMetadata(book), book);
    assert.equal(calls, 1);
  });

  it('does nothing for a plain Readarr server', async () => {
    respond(() => []);
    getSettings().readarr = [{ ...server, baseUrl: '' }];
    assert.deepEqual(await applyChaptarrMetadata(book), book);
    assert.equal(calls, 0);
  });
});
