import type { HardcoverBookDetails } from '@server/api/hardcover/interfaces';
import ReadarrAPI from '@server/api/servarr/readarr';
import cacheManager from '@server/lib/cache';
import { chaptarrNativeBaseUrl } from '@server/lib/scanners/readarr/hardcoverResolver';
import { getSettings, type ReadarrSettings } from '@server/lib/settings';
import logger from '@server/logger';

/**
 * Chaptarr's metadata is preferred over Hardcover's wherever Chaptarr knows the book. Hardcover
 * stays the source of the ID, cover, series, tags and ratings, and of books Chaptarr lacks.
 */

const LOOKUP_TIMEOUT_MS = 4000;
const FOUND_TTL_SECONDS = 6 * 60 * 60;
// Short, so an unreachable Chaptarr is neither hammered nor ignored for long.
const FAILED_TTL_SECONDS = 5 * 60;

export interface ChaptarrLookupBook {
  foreignBookId?: string;
  title?: string;
  overview?: string;
  releaseDate?: string;
  author?: { foreignAuthorId?: string; authorName?: string };
}

class ChaptarrMetadataAPI extends ReadarrAPI {
  public lookupWork = async (hcId: number) =>
    (
      await this.axios.get<ChaptarrLookupBook[]>('/book/lookup', {
        params: { term: `work:${hcId}` },
        timeout: LOOKUP_TIMEOUT_MS,
      })
    ).data;
}

export const mergeChaptarrMetadata = (
  book: HardcoverBookDetails,
  chaptarr: ChaptarrLookupBook
): HardcoverBookDetails => {
  const merged = {
    ...book,
    title: chaptarr.title?.trim() || book.title,
    description: chaptarr.overview?.trim() || book.description,
  };

  // Chaptarr sometimes reports a reissue's date, so only let it fill a gap or sharpen a date
  // within the same year (Hardcover often just has 1 January).
  const releaseDate = chaptarr.releaseDate?.slice(0, 10);
  if (
    releaseDate &&
    (!book.release_date ||
      book.release_date.slice(0, 4) === releaseDate.slice(0, 4))
  ) {
    merged.release_date = releaseDate;
  }

  // Hardcover sorts contributors by popularity. Lead with the actual author, keep the others.
  const authorId = Number(chaptarr.author?.foreignAuthorId);
  const authorName = chaptarr.author?.authorName;
  if (Number.isInteger(authorId) && authorId > 0 && authorName) {
    const contributions = book.contributions ?? [];
    const known = contributions.find((c) => c.author?.id === authorId);
    merged.contributions = [
      known ??
        ({
          author: { id: authorId, name: authorName },
        } as HardcoverBookDetails['contributions'][number]),
      ...contributions.filter((c) => c !== known),
    ];
  }

  return merged;
};

const findChaptarr = (): ReadarrSettings | undefined => {
  const servers = getSettings().readarr.filter(
    (server) => chaptarrNativeBaseUrl(server) !== null
  );
  return servers.find((server) => server.isDefault) ?? servers[0];
};

/** The book with Chaptarr's metadata applied, or unchanged if Chaptarr can't help. */
export const applyChaptarrMetadata = async (
  book: HardcoverBookDetails
): Promise<HardcoverBookDetails> => {
  const server = findChaptarr();
  if (!server) {
    return book;
  }

  const cache = cacheManager.getCache('readarr').data;
  const cacheKey = `chaptarr:metadata:${book.id}`;
  let match = cache.get<ChaptarrLookupBook>(cacheKey);

  if (!match) {
    try {
      const results = await new ChaptarrMetadataAPI({
        apiKey: server.apiKey,
        url: ReadarrAPI.buildUrl(server, '/api/v1'),
      }).lookupWork(book.id);
      match = results.find((r) => Number(r.foreignBookId) === book.id) ?? {};
      cache.set(cacheKey, match, FOUND_TTL_SECONDS);
    } catch (e) {
      logger.debug('Chaptarr metadata unavailable, using Hardcover', {
        label: 'Chaptarr Metadata',
        bookId: book.id,
        errorMessage: e.message,
      });
      match = {};
      cache.set(cacheKey, match, FAILED_TTL_SECONDS);
    }
  }

  return mergeChaptarrMetadata(book, match);
};
