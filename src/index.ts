import { PassThrough, Readable } from 'stream';
import miniget from 'miniget';
import m3u8Parser from './m3u8-parser';
import DashMPDParser from './dash-mpd-parser';
import { Callback, Queue } from './queue';
import { humanStr } from './parse-time';
import KeyManager from './key-manager';
import {
  Item,
  Media as ParserMedia,
  isSet,
  selectMedia,
  selectVariant,
  Variant as ParserVariant,
} from './parser';

namespace m3u8stream {
  export type Variant = ParserVariant;
  export type Media = ParserMedia;
  export type Selection = string | number | Variant | Media;
  export type Selector =
    Selection | ((choices: PlaylistInfo) => Selection | null | undefined);

  export interface Options {
    begin?: number | string;
    end?: number | string;
    duration?: number | string;
    liveBuffer?: number;
    chunkReadahead?: number;
    highWaterMark?: number;
    requestOptions?: miniget.Options;
    parser?: 'm3u8' | 'dash-mpd';
    select?: Selector;
  }

  export interface InspectOptions {
    requestOptions?: miniget.Options;
    parser?: 'm3u8' | 'dash-mpd';
  }

  export interface PlaylistInfo {
    variants: Variant[];
    media: Media[];
  }

  export interface Progress {
    segmentNum: number;
    totalSegments: number;
    downloadedBytes: number;
  }

  export interface Segment {
    num: number;
    size: number;
    duration: number;
    url: string;
    discontinuity?: boolean;
    discontinuitySequence?: number;
  }

  export interface Stream extends PassThrough {
    end: () => this;
    on(event: 'progress', listener: (progress: Progress) => void): this;
    on(event: 'segment', listener: (segment: Segment) => void): this;
    on(event: 'variants', listener: (variants: Variant[]) => void): this;
    on(event: 'media', listener: (media: Media[]) => void): this;
    on(event: string | symbol, listener: (...args: any) => void): this;
  }

  export interface m3u8streamFunc {
    (playlistURL: string, options?: m3u8stream.Options): Stream;
    inspect(
      playlistURL: string,
      options?: m3u8stream.InspectOptions,
    ): Promise<m3u8stream.PlaylistInfo>;
    parseTimestamp(time: number | string): number;
    m3u8stream: m3u8streamFunc;
    default: m3u8streamFunc;
  }
}

interface TimedItem extends Item {
  time: number;
}

const supportedParsers = {
  m3u8: m3u8Parser,
  'dash-mpd': DashMPDParser,
};

const resolveChoices = (
  variants: ParserVariant[],
  media: ParserMedia[],
  baseURL: string,
): m3u8stream.PlaylistInfo => ({
  variants: variants.map((variant) =>
    variant.url
      ? { ...variant, url: new URL(variant.url, baseURL).toString() }
      : { ...variant },
  ),
  media: media.map((rendition) =>
    rendition.uri
      ? { ...rendition, uri: new URL(rendition.uri, baseURL).toString() }
      : { ...rendition },
  ),
});

interface ResolvedSelection {
  variant?: ParserVariant;
  media?: ParserMedia;
}

type ParserType = 'm3u8' | 'dash-mpd';

const isMpdURL = (url: string): boolean => /\.mpd(?:[?#]|$)/i.test(url);

const detectFromContentType = (
  contentType?: string,
): ParserType | undefined => {
  if (!contentType) {
    return undefined;
  }
  const type = contentType.split(';')[0].trim().toLowerCase();
  if (type === 'application/dash+xml') {
    return 'dash-mpd';
  }
  if (/(?:mpegurl|m3u8)/.test(type)) {
    return 'm3u8';
  }
  return undefined;
};

const detectFromContent = (content: string): ParserType | undefined => {
  const head = content.replace(/^\uFEFF/, '').trimStart();
  if (/^#EXTM3U/i.test(head)) {
    return 'm3u8';
  }
  if (/<MPD[\s>]/i.test(head.slice(0, 4096))) {
    return 'dash-mpd';
  }
  return undefined;
};

const detectParserType = (
  url: string,
  content: string,
  explicit?: ParserType,
  contentType?: string,
): ParserType =>
  explicit ||
  detectFromContent(content) ||
  detectFromContentType(contentType) ||
  (isMpdURL(url) ? 'dash-mpd' : 'm3u8');

const inspect = (
  playlistURL: string,
  options: m3u8stream.InspectOptions = {},
): Promise<m3u8stream.PlaylistInfo> =>
  new Promise((resolve, reject) => {
    if (options.parser && !supportedParsers[options.parser]) {
      throw TypeError(`parser '${options.parser}' not supported`);
    }
    let finalURL = playlistURL;
    let contentType: string | undefined;
    let settled = false;
    const fail = (err: Error): void => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    const request = miniget(playlistURL, options.requestOptions);
    request.on('redirect', (redirectURL: string) => {
      finalURL = redirectURL;
    });
    request.on('response', (response: { headers: Record<string, string> }) => {
      contentType = response.headers['content-type'];
    });
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('error', fail);
    request.on('end', () => {
      const xml = Buffer.concat(chunks).toString('utf8');
      const parserType = detectParserType(
        finalURL,
        xml,
        options.parser,
        contentType,
      );
      try {
        if (parserType === 'dash-mpd') {
          const variants = DashMPDParser.parseVariants(xml);
          settled = true;
          resolve(resolveChoices(variants, [], finalURL));
        } else {
          m3u8Parser.parseMaster(xml).then(({ variants, media }) => {
            try {
              const info = resolveChoices(variants, media, finalURL);
              settled = true;
              resolve(info);
            } catch (err) {
              fail(err as Error);
            }
          }, fail);
        }
      } catch (err) {
        fail(err as Error);
      }
    });
  });

const formatByteRange = (range: { start: number; end?: number }): string =>
  `${range.start}-${range.end ?? ''}`;

const itemKey = (
  url: string,
  range?: { start: number; end?: number },
): string => (range ? `${url}@${formatByteRange(range)}` : url);

let m3u8stream = ((
  playlistURL: string,
  options: m3u8stream.Options = {},
): m3u8stream.Stream => {
  const stream = new PassThrough({
    highWaterMark: options.highWaterMark,
  }) as m3u8stream.Stream;
  const chunkReadahead = options.chunkReadahead || 3;
  // 20 seconds.
  const liveBuffer = options.liveBuffer || 20000;
  const requestOptions = options.requestOptions;
  if (options.parser && !supportedParsers[options.parser]) {
    throw TypeError(`parser '${options.parser}' not supported`);
  }
  let isDash = false;
  let selectionEvaluated = false;
  let selectionResult: ResolvedSelection | null = null;

  const evaluateSelection = (
    variants: ParserVariant[],
    media: ParserMedia[],
  ): ResolvedSelection | null => {
    if (selectionEvaluated) {
      return selectionResult;
    }
    selectionEvaluated = true;
    const selectOption = options.select;
    const selection: m3u8stream.Selection | null | undefined =
      typeof selectOption === 'function'
        ? selectOption({ variants, media })
        : selectOption;
    if (selection === null || selection === undefined) {
      selectionResult = null;
      return null;
    }
    const mediaMatch = selectMedia(media, selection);
    const resolved: ResolvedSelection = mediaMatch
      ? { media: mediaMatch }
      : { variant: selectVariant(variants, selection) };
    if (!resolved.variant && !resolved.media) {
      throw new Error('Selected stream not found');
    }
    selectionResult = resolved;
    return resolved;
  };

  const dashSelector = (
    variants: ParserVariant[],
  ): ParserVariant | undefined => {
    const resolved = evaluateSelection(variants, []);
    return resolved?.variant;
  };
  if (isSet(options.end) && isSet(options.duration)) {
    throw TypeError('Options `end` and `duration` cannot be used together');
  }

  const isLive = options.begin === 'live';
  const applyLiveBuffer = (time: number): number =>
    isLive ? Math.max(time - liveBuffer, 0) : time;
  const isRelativeTime = (time?: number | string): boolean =>
    typeof time === 'string' && time !== 'live';
  const isAbsoluteTime = (time?: number | string): boolean =>
    typeof time === 'number';

  let begin = isLive ? Infinity : 0;
  if (isSet(options.begin) && !isLive) {
    begin = isRelativeTime(options.begin)
      ? humanStr(options.begin)
      : applyLiveBuffer(options.begin as number);
  }
  const durationMs = isSet(options.duration)
    ? isRelativeTime(options.duration)
      ? humanStr(options.duration)
      : (options.duration as number)
    : undefined;

  let end = Infinity;
  if (isSet(options.end)) {
    end = isRelativeTime(options.end)
      ? humanStr(options.end)
      : applyLiveBuffer(options.end as number);
  } else if (isSet(durationMs) && !isLive) {
    end = begin + durationMs;
  }
  const sameTimeBasis =
    !isLive &&
    (isSet(options.duration) ||
      (isRelativeTime(options.end) && !isSet(options.begin)) ||
      (isRelativeTime(options.begin) && isRelativeTime(options.end)) ||
      (isAbsoluteTime(options.begin) && isAbsoluteTime(options.end)));
  if (sameTimeBasis && begin >= end) {
    throw RangeError('Option `begin` must be before `end`');
  }

  const forwardEvents = (req: miniget.Stream) => {
    for (let event of [
      'abort',
      'request',
      'response',
      'redirect',
      'retry',
      'reconnect',
    ]) {
      req.on(event, stream.emit.bind(stream, event));
    }
  };

  let currSegment: Readable | null;
  const streamQueue = new Queue(
    (req: Readable, callback): void => {
      currSegment = req;
      // Count the size manually, since the `content-length` header is not
      // always there.
      let size = 0;
      req.on('data', (chunk: Buffer) => (size += chunk.length));
      req.pipe(stream, { end: false });
      req.on('end', () => callback(null, size));
    },
    { concurrency: 1 },
  );

  const keyManager = new KeyManager(requestOptions, forwardEvents);

  let segmentNumber = 0;
  let downloaded = 0;
  const requestQueue = new Queue(
    (segment: Item, callback: Callback): void => {
      let reqOptions = Object.assign({}, requestOptions);
      if (segment.range) {
        reqOptions.headers = Object.assign({}, reqOptions.headers, {
          Range: `bytes=${formatByteRange(segment.range)}`,
        });
      }
      const req = miniget(
        new URL(segment.url, playlistURL).toString(),
        reqOptions,
      );
      forwardEvents(req);

      const segmentStream = new PassThrough();
      segmentStream.on('error', () => undefined);
      segmentStream.on('close', () => req.destroy());

      const destroyWithError = (err: Error) => {
        req.destroy();
        segmentStream.destroy(err);
        callback(err);
      };

      req.on('error', destroyWithError);

      streamQueue.push(segmentStream, (_, size) => {
        downloaded += +size;
        const segmentItem: m3u8stream.Segment = {
          num: ++segmentNumber,
          size: size,
          duration: segment.duration,
          url: segment.url,
        };
        if (segment.discontinuity) {
          segmentItem.discontinuity = true;
        }
        if (isSet(segment.discontinuitySequence)) {
          segmentItem.discontinuitySequence = segment.discontinuitySequence;
        }
        stream.emit('segment', segmentItem);
        stream.emit('progress', {
          segmentNum: segmentItem.num,
          totalSegments: requestQueue.total,
          downloadedBytes: downloaded,
        });
        callback(null);
      });

      keyManager
        .getDecipher(segment.key, playlistURL, segment.seq)
        .then((decipher) => {
          if (ended) {
            req.destroy();
            segmentStream.destroy();
            return;
          }
          if (decipher) {
            decipher.on('error', destroyWithError);
            req.pipe(decipher).pipe(segmentStream);
          } else {
            req.pipe(segmentStream);
          }
        })
        .catch((err) => {
          if (ended) {
            return;
          }
          destroyWithError(err);
        });
    },
    { concurrency: chunkReadahead },
  );

  const onError = (err: Error): void => {
    stream.emit('error', err);
    // Stop on any error.
    stream.end();
  };

  // When to look for items again.
  let refreshThreshold: number;
  let minRefreshTime: number;
  let refreshTimeout: NodeJS.Timeout;
  let fetchingPlaylist = true;
  let ended = false;
  let noMoreItems = false;
  let lastRefresh: number;

  const onQueuedEnd = (err: Error | null): void => {
    currSegment = null;
    if (err) {
      onError(err);
    } else if (
      !fetchingPlaylist &&
      !ended &&
      !noMoreItems &&
      requestQueue.tasks.length + requestQueue.active <= refreshThreshold
    ) {
      let ms = Math.max(0, minRefreshTime - (Date.now() - lastRefresh));
      fetchingPlaylist = true;
      refreshTimeout = setTimeout(refreshPlaylist, ms);
    } else if (
      (ended || noMoreItems) &&
      !requestQueue.tasks.length &&
      !requestQueue.active
    ) {
      stream.end();
    }
  };

  let currPlaylist: miniget.Stream | null;
  let lastSeq: number;
  let lastInit: string;
  let masterEmitted = false;
  const seenDashItems = new Set<string>();
  const maxSeenDashItems = 1000;
  const evictOldestSeen = (): void => {
    const oldest = seenDashItems.values().next().value;
    seenDashItems.delete(oldest!);
  };
  let starttime = 0;
  let targetDuration = 0;
  let lastDuration = 0;

  const refreshPlaylist = (): void => {
    lastRefresh = Date.now();
    const request = miniget(playlistURL, requestOptions);
    currPlaylist = request;
    let contentType: string | undefined;
    request.on('error', onError);
    request.on('redirect', (redirectURL: string) => {
      playlistURL = new URL(redirectURL, playlistURL).toString();
    });
    request.on('response', (response: { headers: Record<string, string> }) => {
      contentType = response.headers['content-type'];
    });
    forwardEvents(request);
    const startParser = (
      parserType: ParserType,
      playlistText: string,
    ): void => {
      isDash = parserType === 'dash-mpd';
      const parser =
        parserType === 'dash-mpd'
          ? new DashMPDParser(
              undefined,
              options.select === undefined ? undefined : dashSelector,
            )
          : new m3u8Parser();
      parser.on('error', onError);
      parser.on('starttime', (a: number) => {
        if (starttime) {
          return;
        }
        starttime = a;

        if (isSet(durationMs) && !isSet(options.begin)) {
          begin += starttime;
          end += starttime;
        }
        if (isRelativeTime(options.begin) && begin >= 0) {
          begin += starttime;
          if (isSet(options.duration)) {
            end += starttime;
          }
        }
        if (isRelativeTime(options.end)) {
          end += starttime;
        }
        if (!isLive && begin >= end) {
          onError(new RangeError('Option `begin` must be before `end`'));
        }
      });
      parser.on('endlist', () => {
        noMoreItems = true;
      });
      parser.on('targetduration', (ms: number) => {
        targetDuration = ms;
      });
      const variants: m3u8stream.Variant[] = [];
      parser.on('variant', (variant: m3u8stream.Variant) => {
        variants.push(variant);
      });
      const mediaOptions: m3u8stream.Media[] = [];
      parser.on('media', (media: m3u8stream.Media) => {
        mediaOptions.push(media);
      });

      let addedItems: any[] = [];
      const addItem = (item: TimedItem): void => {
        if (item.init) {
          const initKey = itemKey(item.url, item.range);
          if (initKey === lastInit) {
            return;
          }
          lastInit = initKey;
        } else if (isDash) {
          const key = `${itemKey(item.url, item.range)}@${item.seq}`;
          if (seenDashItems.has(key)) {
            return;
          }
          seenDashItems.add(key);
          if (seenDashItems.size > maxSeenDashItems) {
            evictOldestSeen();
          }
        } else {
          if (item.seq <= lastSeq) {
            return;
          }
          lastSeq = item.seq;
        }
        if (isLive && isSet(durationMs) && end === Infinity) {
          end = item.time + durationMs;
        }
        if (item.time >= end) {
          noMoreItems = true;
          return;
        }
        begin = item.time;
        requestQueue.push(item, onQueuedEnd);
        addedItems.push(item);
      };

      let tailedItems: TimedItem[] = [],
        tailedItemsDuration = 0;
      parser.on('item', (item: Item) => {
        let timedItem = { time: starttime, ...item };
        if (timedItem.time >= end) {
          noMoreItems = true;
          return;
        }
        if (begin <= timedItem.time) {
          addItem(timedItem);
        } else {
          tailedItems.push(timedItem);
          tailedItemsDuration += timedItem.duration;
          // Only keep the last `liveBuffer` of items.
          while (
            tailedItems.length > 1 &&
            tailedItemsDuration - tailedItems[0].duration > liveBuffer
          ) {
            const lastItem = tailedItems.shift() as TimedItem;
            tailedItemsDuration -= lastItem.duration;
          }
        }
        starttime += timedItem.duration;
        lastDuration = timedItem.duration || lastDuration;
      });

      parser.on('end', () => {
        currPlaylist = null;
        if (!masterEmitted && (variants.length || mediaOptions.length)) {
          masterEmitted = true;
          const resolved = resolveChoices(variants, mediaOptions, playlistURL);
          stream.emit('variants', resolved.variants);
          stream.emit('media', resolved.media);
        }
        // This is a master playlist, follow the chosen variant or rendition.
        if (!isDash && (variants.length || mediaOptions.length)) {
          if (isSet(options.select)) {
            let resolved: ResolvedSelection | null;
            try {
              resolved = evaluateSelection(variants, mediaOptions);
            } catch (err) {
              onError(err as Error);
              return;
            }
            if (!resolved) {
              noMoreItems = true;
              stream.end();
              return;
            }
            if (resolved.media) {
              if (!resolved.media.uri) {
                onError(new Error('Selected rendition has no URI'));
                return;
              }
              playlistURL = new URL(resolved.media.uri, playlistURL).toString();
              refreshPlaylist();
              return;
            }
            if (resolved.variant) {
              playlistURL = new URL(
                resolved.variant.url as string,
                playlistURL,
              ).toString();
              refreshPlaylist();
              return;
            }
          } else if (variants.length) {
            const variant = selectVariant(variants)!;
            playlistURL = new URL(
              variant.url as string,
              playlistURL,
            ).toString();
            refreshPlaylist();
            return;
          }
        }

        // If we are too ahead of the stream, make sure to get the
        // latest available items with a small buffer.
        if (!addedItems.length && tailedItems.length) {
          tailedItems.forEach((item) => {
            addItem(item);
          });
        }

        // Refresh the playlist when remaining segments get low.
        refreshThreshold = Math.max(1, Math.ceil(addedItems.length * 0.01));

        // Reload after the target duration, or half of it if nothing new came
        // in (RFC 8216 6.3.4). DASH has no target duration, so the last
        // segment's stands in.
        minRefreshTime = Math.max(
          250,
          (targetDuration || lastDuration) / (addedItems.length ? 1 : 2),
        );

        fetchingPlaylist = false;
        onQueuedEnd(null);
      });
      parser.end(playlistText);
    };
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const playlistText = Buffer.concat(chunks).toString('utf8');
      const parserType = detectParserType(
        playlistURL,
        playlistText,
        options.parser,
        contentType,
      );
      startParser(parserType, playlistText);
    });
  };
  refreshPlaylist();

  const cleanup = (): void => {
    ended = true;
    for (const task of streamQueue.tasks) {
      task.item.destroy();
    }
    streamQueue.die();
    requestQueue.die();
    clearTimeout(refreshTimeout);
    currPlaylist?.destroy();
    currSegment?.destroy();
    keyManager.clear();
  };

  stream._destroy = (
    err: Error | null,
    callback: (error?: Error | null) => void,
  ): void => {
    cleanup();
    callback(err);
  };

  stream.end = () => {
    cleanup();
    PassThrough.prototype.end.apply(stream);
    return stream;
  };

  return stream;
}) as m3u8stream.m3u8streamFunc;
m3u8stream.inspect = inspect;
m3u8stream.parseTimestamp = humanStr;
m3u8stream.m3u8stream = m3u8stream;
m3u8stream.default = m3u8stream;

// Statically recognizable exports for Node.js cjs-module-lexer (ESM named import support)
module.exports.default = m3u8stream;
module.exports.m3u8stream = m3u8stream;
module.exports.inspect = inspect;
module.exports.parseTimestamp = m3u8stream.parseTimestamp;

export = m3u8stream;
