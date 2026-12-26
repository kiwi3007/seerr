import ExternalAPI from '@server/api/externalapi';
import { Batcher } from '@server/api/hardcover/batcher';
import {
  AUTHOR,
  BOOK,
  BOOK_RESULT,
  SERIES,
  VALID_BOOK_HEADERS,
} from '@server/api/hardcover/constants';
import { TokenBucket } from '@server/api/hardcover/tokenBucket';
import cacheManager from '@server/lib/cache';
import { applyChaptarrMetadata } from '@server/lib/chaptarrMetadata';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import type { AxiosError, AxiosRequestConfig, AxiosResponse } from 'axios';

import type {
  AuthorByPKResponse,
  BookResponse,
  Books,
  BookTrendingResponse,
  HardcoverAuthorDetails,
  HardcoverAuthorResult,
  HardcoverBookDetails,
  HardcoverBookResult,
  HardcoverSearchHit,
  HardcoverSearchMultiResponse,
  HardcoverSearchResponse,
  HardcoverSeries,
  SeriesByPKResponse,
  Tags,
} from './interfaces';

interface DiscoverBookOptions {
  page?: number;
}

interface SearchOptions {
  query?: string;
  page?: number;
}

// Hardcover's free plan allows bursts of 10 requests and refills 1 per second.
// Each top-level GraphQL field costs one token, however much it returns.
// https://docs.hardcover.app/api/getting-started/
const RATE_LIMIT_BURST = 10;
const RATE_LIMIT_REFILL_PER_SECOND = 1;
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 10000;
const RETRYABLE_STATUSES = [429, 502, 503, 504];
const DETAIL_CACHE_TTL_SECONDS = 21600;
const LIST_CACHE_TTL_SECONDS = 3600;
// A request costs one token whatever its size, so ask for more results less often.
const SEARCH_PAGE_SIZE = 50;
const BOOK_BATCH_WINDOW_MS = 50;
const BOOK_BATCH_MAX_SIZE = 25;

// Every `new Hardcover()` has its own axios instance, so the limiter has to be
// shared at module level to cover all of them.
export const hardcoverRateLimiter = new TokenBucket(
  RATE_LIMIT_BURST,
  RATE_LIMIT_REFILL_PER_SECOND
);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const syncRateLimit = (headers: AxiosResponse['headers'] | undefined): void => {
  if (!headers) {
    return;
  }
  const remaining = Number(headers['x-ratelimit-remaining']);
  const limit = Number(headers['x-ratelimit-limit']);
  if (Number.isFinite(remaining)) {
    hardcoverRateLimiter.sync(remaining, limit);
  }
};

const getRetryDelay = (error: AxiosError, attempt: number): number => {
  const retryAfter = Number(error.response?.headers?.['retry-after']);
  if (Number.isFinite(retryAfter) && retryAfter >= 0) {
    return Math.min(retryAfter * 1000, MAX_RETRY_DELAY_MS);
  }
  const backoff = RETRY_BASE_DELAY_MS * 2 ** attempt;
  return Math.min(backoff + Math.random() * 250, MAX_RETRY_DELAY_MS);
};

type RetryableRequestConfig = AxiosRequestConfig & {
  hardcoverRetries?: number;
};

interface BooksDetailsResponse {
  data: { books: HardcoverBookDetails[] };
}

const bookCacheKey = (bookId: number) => `hardcover:book:${bookId}`;

// Book cards on a page each ask for their own details at the same moment.
// Coalescing them into one `books(where: {id: {_in: ...}})` query costs one
// rate limit token instead of one per book.
const bookBatcher = new Batcher<number, HardcoverBookDetails>(
  (bookIds) => new Hardcover().fetchBookDetails(bookIds),
  { windowMs: BOOK_BATCH_WINDOW_MS, maxBatchSize: BOOK_BATCH_MAX_SIZE }
);

export const getHeader = (tags: Tags): string | null => {
  if (!tags.Genre?.length) {
    return null;
  }

  for (const genre of tags.Genre) {
    if (genre.tagSlug && VALID_BOOK_HEADERS.includes(genre.tagSlug)) {
      return genre.tagSlug;
    }
  }

  return null;
};

class Hardcover extends ExternalAPI {
  constructor() {
    const token = getSettings().main.hardcoverapikey;
    super(
      'https://api.hardcover.app/v1/graphql',
      {},
      {
        nodeCache: cacheManager.getCache('hardcover').data,
        headers: {
          authorization: `Bearer ${token}`,
        },
      }
    );

    this.axios.interceptors.request.use(async (config) => {
      const wait = hardcoverRateLimiter.reserve();
      if (wait > 0) {
        await sleep(wait);
      }
      return config;
    });
    this.axios.interceptors.response.use(
      (response) => {
        syncRateLimit(response.headers);
        // GraphQL errors arrive as a 200. Reject them here so they aren't cached.
        if (!response.data?.data) {
          throw new Error(
            response.data?.errors?.[0]?.message ?? 'empty response'
          );
        }
        return response;
      },
      async (error: AxiosError) => {
        syncRateLimit(error.response?.headers);
        const config = error.config as RetryableRequestConfig | undefined;
        const status = error.response?.status;
        if (!config || !status || !RETRYABLE_STATUSES.includes(status)) {
          throw error;
        }

        const attempt = config.hardcoverRetries ?? 0;
        if (attempt >= MAX_RETRIES) {
          logger.warn('Hardcover request failed after retries', {
            label: 'Hardcover',
            status,
            attempts: attempt + 1,
          });
          throw error;
        }

        const delay = getRetryDelay(error, attempt);
        logger.debug('Hardcover request rejected, retrying', {
          label: 'Hardcover',
          status,
          attempt: attempt + 1,
          delayMs: Math.round(delay),
        });
        hardcoverRateLimiter.blockFor(delay);
        config.hardcoverRetries = attempt + 1;
        return this.axios.request(config);
      }
    );
  }

  private getTrendingBooks = async (offset = 0): Promise<number[]> => {
    try {
      const now = new Date();
      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      const fromDate = thirtyDaysAgo.toISOString().split('T')[0];
      const toDate = new Date().toISOString().split('T')[0];

      const data = await this.post<BookTrendingResponse>(
        '/',
        {
          query: `
          query Books_trending($fromDate: date!, $toDate: date!, $offset: Int!) {
            books_trending(from: $fromDate, to: $toDate, offset: $offset, limit: 50) {
              ids
            }
          }
        `,
          variables: {
            fromDate,
            toDate,
            offset,
          },
        },
        undefined,
        LIST_CACHE_TTL_SECONDS
      );

      if (!data || !data.data || !data.data.books_trending) {
        throw new Error(
          `Invalid API response structure: ${JSON.stringify(data)}`
        );
      }

      const bookIds = data.data.books_trending.ids;

      if (!Array.isArray(bookIds)) {
        throw new Error(
          `Expected books_trending.ids to be an array, got: ${typeof bookIds}`
        );
      }

      return bookIds;
    } catch (error) {
      throw new Error(`Error fetching trending books: ${error.message}`);
    }
  };

  private createMultiSearchResults = (
    hits: HardcoverSearchHit[]
  ): (HardcoverBookResult | HardcoverAuthorResult)[] => {
    const results = [];
    const seenAuthors = new Set();

    for (const hit of hits) {
      for (const contrib of hit.document.contributions || []) {
        if (
          contrib.contribution === null &&
          contrib.author?.id &&
          !seenAuthors.has(contrib.author.id)
        ) {
          results.push({ ...contrib.author, media_type: 'author' });
          seenAuthors.add(contrib.author.id);
        }
      }

      if (!hit.document.compilation) {
        results.push({
          ...hit.document,
          id: +hit.document.id,
          media_type: 'book',
        });
      }
    }

    return results as (HardcoverBookResult | HardcoverAuthorResult)[];
  };

  public search = async ({
    query,
    page = 1,
  }: SearchOptions = {}): Promise<HardcoverSearchMultiResponse> => {
    try {
      const searchData = await this.post<HardcoverSearchResponse>(
        '/',
        {
          query: `
          query Search($query: String!, $page: Int!) {
            search(
              query: $query
              page: $page
              per_page: ${SEARCH_PAGE_SIZE}
              query_type: "book"
              fields: "title,isbns,series_names,author_names,alternative_titles"
              weights: "5,1,3,5,1"
              sort: "ratings_count:desc,_text_match:desc"
            ) {
              results
            }
          }
        `,
          variables: {
            query: query,
            page: page,
          },
        },
        undefined,
        LIST_CACHE_TTL_SECONDS
      );

      const hits = searchData.data.search.results.hits || [];

      const results = this.createMultiSearchResults(hits);

      const total_results = searchData.data.search.results.found || 0;

      return {
        results,
        page: page,
        total_results: total_results,
        total_pages: Math.ceil(total_results / SEARCH_PAGE_SIZE),
      };
    } catch (e) {
      throw new Error(
        `[HARDCOVER] Failed to fetch search results: ${e.message}`
      );
    }
  };

  public getDiscoverBooks = async ({
    page = 1,
  }: DiscoverBookOptions = {}): Promise<BookResponse> => {
    try {
      const offset = Math.floor((page - 1) * 50);

      const ids = await this.getTrendingBooks(offset);

      return {
        data: await this.getBooks(ids),
        page: page,
        total_results: 10000,
        total_pages: 200,
      };
    } catch (e) {
      throw new Error(
        `[HARDCOVER] Failed to fetch discover books: ${e.message}`
      );
    }
  };

  public getAuthor = async (
    authorId: number
  ): Promise<HardcoverAuthorDetails> => {
    try {
      const data = await this.post<AuthorByPKResponse>(
        '/',
        {
          query: `
          query Authors_by_pk($authorId: Int!) {
            authors_by_pk(id: $authorId) {
              ${AUTHOR}
              contributions(
                where: {book: {book_status_id: {_eq: "1"}, compilation: {_eq: false}, default_physical_edition: {language_id: {_eq: 1}}}, _or: [{contribution: {_is_null: true}}, {contribution: {_nin: ["Narrator", "Translator", "Illustrator"]}}]}
                order_by: {book: {users_count: desc}}
              ) {
                id
                book {
                  ${BOOK_RESULT}
                }
              }
            }
          }
        `,
          variables: {
            authorId,
          },
        },
        undefined,
        DETAIL_CACHE_TTL_SECONDS
      );

      return data.data.authors_by_pk;
    } catch (e) {
      throw new Error(
        `[HARDCOVER] Failed to fetch author details: ${e.message}`
      );
    }
  };

  public getBooks = async (bookIds: number[]): Promise<Books> => {
    try {
      const data = await this.post<BookResponse>(
        '/',
        {
          query: `
          query Books($bookIds: [Int!]!) {
              books(where: { id: { _in: $bookIds } }) {
                  ${BOOK_RESULT}
              }
          }
        `,
          variables: {
            bookIds,
          },
        },
        undefined,
        LIST_CACHE_TTL_SECONDS
      );

      const bookMap = new Map(data.data.books.map((book) => [book.id, book]));

      const orderedBooks = bookIds
        .map((id) => bookMap.get(id))
        .filter((book): book is HardcoverBookResult => book !== undefined);

      return { books: orderedBooks };
    } catch (e) {
      throw new Error(`[HARDCOVER] Failed to fetch book details: ${e.message}`);
    }
  };

  public getBook = async (bookId: number): Promise<HardcoverBookDetails> => {
    const cache = cacheManager.getCache('hardcover').data;
    const cached = cache.get<HardcoverBookDetails>(bookCacheKey(bookId));
    if (cached) {
      return applyChaptarrMetadata(cached);
    }

    try {
      return await applyChaptarrMetadata(await bookBatcher.load(bookId));
    } catch (e) {
      throw new Error(`[HARDCOVER] Failed to fetch book details: ${e.message}`);
    }
  };

  // Fetches several books in one request. Used by the batcher behind getBook.
  public fetchBookDetails = async (
    bookIds: number[]
  ): Promise<Map<number, HardcoverBookDetails>> => {
    const data = await this.post<BooksDetailsResponse>(
      '/',
      {
        query: `
        query Books($bookIds: [Int!]!) {
          books(where: {id: {_in: $bookIds}}) {
            ${BOOK}
            contributions(order_by: {author: {users_count: desc}}, where: {_or: [{contribution: {_is_null: true}}, {contribution: {_nin: ["Narrator", "Translator", "Illustrator"]}}]}) {
              author {
                ${AUTHOR}
              }
            }
            book_series(order_by: {featured: desc}) {
              position
              series_id
              series {
                ${SERIES}
              }
            }
          }
        }
        `,
        variables: {
          bookIds,
        },
      },
      undefined,
      0
    );

    const cache = cacheManager.getCache('hardcover').data;
    const books = new Map<number, HardcoverBookDetails>();
    for (const book of data.data.books) {
      books.set(book.id, book);
      cache.set(bookCacheKey(book.id), book, DETAIL_CACHE_TTL_SECONDS);
    }
    return books;
  };

  public getSeries = async (seriesId: number): Promise<HardcoverSeries> => {
    try {
      const data = await this.post<SeriesByPKResponse>(
        '/',
        {
          query: `
          query Series($seriesId: Int!) {
            series_by_pk(id: $seriesId) {
              id
              name
              description
              primary_books_count
              books_count
              book_series(
                order_by: [{position: asc}, {book: {users_count: desc}}]
                distinct_on: position
                where: {book: {book_status_id: {_eq: "1"}, compilation: {_eq: false}, release_date: {_is_null: false}}, position: {_gt: "0"}}
              ) {
                series_id
                position
                book {
                  ${BOOK_RESULT}
                }
              }
            }
          }
        `,
          variables: {
            seriesId,
          },
        },
        undefined,
        DETAIL_CACHE_TTL_SECONDS
      );

      return data.data.series_by_pk;
    } catch (e) {
      throw new Error(`[HARDCOVER] Failed to fetch book details: ${e.message}`);
    }
  };

  /** Distinct Hardcover book IDs that the given Hardcover edition IDs belong to. */
  public getBookIdsForEditions = async (
    editionIds: number[]
  ): Promise<number[]> => {
    if (!editionIds.length) {
      return [];
    }

    try {
      const data = await this.post<EditionBookIdsResponse>('/', {
        query: `
          query EditionsById($ids: [Int!]!) {
            editions(where: {id: {_in: $ids}}) {
              book_id
            }
          }
        `,
        variables: { ids: editionIds },
      });

      return distinctBookIds(data);
    } catch (e) {
      throw new Error(
        `[HARDCOVER] Failed to look up editions by ID: ${e.message}`
      );
    }
  };

  /** Distinct Hardcover book IDs whose editions carry any of the given ISBN-13s or ASINs. */
  public getBookIdsForIdentifiers = async ({
    isbn13s,
    asins,
  }: {
    isbn13s: string[];
    asins: string[];
  }): Promise<number[]> => {
    if (!isbn13s.length && !asins.length) {
      return [];
    }

    try {
      const data = await this.post<EditionBookIdsResponse>('/', {
        query: `
          query EditionsByIdentifier($isbns: [String!]!, $asins: [String!]!) {
            editions(where: {_or: [{isbn_13: {_in: $isbns}}, {asin: {_in: $asins}}]}) {
              book_id
            }
          }
        `,
        variables: { isbns: isbn13s, asins },
      });

      return distinctBookIds(data);
    } catch (e) {
      throw new Error(
        `[HARDCOVER] Failed to look up editions by identifier: ${e.message}`
      );
    }
  };

  /** Raw book search keeping title and author names, for identity matching rather than display. */
  public searchBookIdentities = async (
    query: string
  ): Promise<HardcoverBookIdentity[]> => {
    try {
      const data = await this.post<HardcoverSearchResponse>('/', {
        query: `
          query SearchIdentities($query: String!) {
            search(query: $query, query_type: "book", per_page: 10, page: 1) {
              results
            }
          }
        `,
        variables: { query },
      });

      return (data.data.search.results.hits || []).map((hit) => ({
        id: +hit.document.id,
        title: hit.document.title ?? '',
        authorNames: hit.document.author_names ?? [],
      }));
    } catch (e) {
      throw new Error(
        `[HARDCOVER] Failed to search book identities: ${e.message}`
      );
    }
  };
}

interface EditionBookIdsResponse {
  data?: { editions: { book_id: number | null }[] };
  errors?: { message: string }[];
}

export interface HardcoverBookIdentity {
  id: number;
  title: string;
  authorNames: string[];
}

const distinctBookIds = (response: EditionBookIdsResponse): number[] => {
  if (!response.data) {
    throw new Error(response.errors?.[0]?.message ?? 'empty response');
  }

  return [
    ...new Set(
      response.data.editions
        .map((edition) => edition.book_id)
        .filter((id): id is number => typeof id === 'number')
    ),
  ];
};

export default Hardcover;
