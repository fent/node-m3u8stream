import { Writable } from 'stream';
import sax from 'sax';
import { durationStr } from './parse-time';
import {
  Item,
  Parser,
  Variant,
  VariantFilter,
  isSet,
  selectVariant,
} from './parser';

type ByteRange = { start: number; end: number };
type Initialization = { sourceURL?: string; range?: ByteRange };
type TimelineEntry = { duration?: number; repeat?: number; time?: number };

interface SegmentTemplateInfo {
  initialization?: string;
  media?: string;
  timescale?: number;
  startNumber?: number;
  duration?: number;
  presentationTimeOffset?: number;
  availabilityTimeOffset?: number;
  availabilityTimeComplete?: boolean;
}

interface SegmentListInfo {
  timescale?: number;
  duration?: number;
  startNumber?: number;
  presentationTimeOffset?: number;
  availabilityTimeOffset?: number;
  availabilityTimeComplete?: boolean;
  initialization?: Initialization;
  segmentURLs: { media?: string; mediaRange?: ByteRange }[];
}

interface SegmentBaseInfo {
  timescale?: number;
  duration?: number;
  presentationTimeOffset?: number;
  availabilityTimeOffset?: number;
  availabilityTimeComplete?: boolean;
  indexRange?: ByteRange;
  initialization?: Initialization;
  representationIndex?: Initialization;
}

interface UtcTiming {
  schemeIdUri: string;
  value: string;
}

interface PeriodInfo {
  start: number;
  duration: number;
}

const isAbsolute = (url: string): boolean =>
  /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url);

// Matches a plain relative path/query with no scheme, leading slash, or dot segments.
const SIMPLE_REL_PATH_RE =
  /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9_~!$%&'()*+,;=@/?.-]+$/;

const padTemplateValue = (val: string, width: number): string =>
  width ? val.padStart(width, '0') : val;

const resolveRelativeURI = (base: string, target: string): string => {
  const origin = 'http://relative.invalid';
  const absoluteBase = base.startsWith('/');
  const href = new URL(target, `${origin}/${base.replace(/^\/+/, '')}`).href;
  const resolved = href.slice(origin.length);
  return absoluteBase || target.startsWith('/')
    ? resolved
    : resolved.replace(/^\//, '');
};

const resolveURI = (bases: string[], target: string): string => {
  const parts = [...bases.filter((s) => !!s), target];

  let lastAbsIdx = -1;
  for (let i = 0; i < parts.length; i++) {
    if (isAbsolute(parts[i])) {
      lastAbsIdx = i;
    }
  }

  if (lastAbsIdx !== -1) {
    let current = parts[lastAbsIdx];
    for (let i = lastAbsIdx + 1; i < parts.length; i++) {
      current = new URL(parts[i], current).href;
    }
    return current;
  }

  let result = parts[0] || '';
  for (let i = 1; i < parts.length; i++) {
    result = resolveRelativeURI(result, parts[i]);
  }
  return result;
};

const parseByteRange = (rangeStr?: string): ByteRange | null => {
  if (!rangeStr) {
    return null;
  }
  const [start, end] = rangeStr.split('-').map((n) => parseInt(n, 10));
  if (isNaN(start) || isNaN(end)) {
    return null;
  }
  return { start, end };
};

const parseOptionalInt = (value?: string): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const parsed = parseInt(value, 10);
  return isNaN(parsed) ? undefined : parsed;
};

const parseOptionalFloat = (value?: string): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const parsed = parseFloat(value);
  return isNaN(parsed) ? undefined : parsed;
};

const TRUE_VALUES = new Set(['true', '1']);
const FALSE_VALUES = new Set(['false', '0']);

const parseOptionalBoolean = (value?: string): boolean | undefined => {
  const normalized = value?.toLowerCase() ?? '';
  if (TRUE_VALUES.has(normalized)) {
    return true;
  }
  if (FALSE_VALUES.has(normalized)) {
    return false;
  }
  return undefined;
};

const parseSegmentAvailability = (attributes: Record<string, unknown>) => ({
  availabilityTimeOffset: parseOptionalFloat(
    attributes.availabilitytimeoffset as string | undefined,
  ),
  availabilityTimeComplete: parseOptionalBoolean(
    attributes.availabilitytimecomplete as string | undefined,
  ),
});

const mergeDefined = <T extends object>(
  base: T | undefined,
  next: Partial<T>,
): T => {
  const result: Partial<T> = { ...base };
  for (const key of Object.keys(next) as (keyof T)[]) {
    if (isSet(next[key])) {
      result[key] = next[key];
    }
  }
  return result as T;
};

export type VariantSelector = (variants: Variant[]) => Variant | undefined;

/**
 * A wrapper around sax that emits segments.
 */
export default class DashMPDParser extends Writable implements Parser {
  private _chunks: Buffer[];
  private _targetFilter?: VariantFilter;
  private _variantSelector?: VariantSelector;

  constructor(targetID?: VariantFilter, variantSelector?: VariantSelector) {
    super();
    this._chunks = [];
    this._targetFilter = targetID;
    this._variantSelector = variantSelector;
  }

  static parseVariants(xml: string): Variant[] {
    const parser = new DashMPDParser();
    parser.on('error', () => undefined);
    let parseError: Error | null = null;
    const result = parser._extractVariants(xml, (err) => {
      parseError = err as Error;
    });
    if (parseError) {
      throw parseError;
    }
    return result!.variants;
  }

  _write(chunk: Buffer, encoding: string, callback: () => void): void {
    this._chunks.push(chunk);
    callback();
  }

  _final(callback: (err?: Error | null) => void): void {
    const xml = Buffer.concat(this._chunks).toString('utf8');
    this._parseMPD(xml, callback);
  }

  private _extractVariants(
    xml: string,
    callback: (err?: Error | null) => void,
  ): {
    variants: Variant[];
    isStatic: boolean;
    publishTime?: number;
    utcTimings: UtcTiming[];
    periods: PeriodInfo[];
  } | null {
    const variants: Variant[] = [];
    const seenIds = new Set<string>();
    let currentAdaptation: Record<string, string> = {};
    let isStatic = true;
    let publishTime: number | undefined;
    const utcTimings: UtcTiming[] = [];
    const periods: PeriodInfo[] = [];

    const variantParser = sax.parser(false, { lowercase: true });
    variantParser.onerror = (err: Error) => {
      this.destroy(err);
      callback(err);
    };
    variantParser.onopentag = (node) => {
      if (node.name === 'mpd') {
        isStatic = node.attributes.type !== 'dynamic';
        if (node.attributes.publishtime) {
          const parsed = Date.parse(node.attributes.publishtime as string);
          publishTime = isNaN(parsed) ? undefined : parsed;
        }
      } else if (node.name === 'utctiming') {
        utcTimings.push({
          schemeIdUri: (node.attributes.schemeiduri as string) || '',
          value: (node.attributes.value as string) || '',
        });
      } else if (node.name === 'period') {
        const duration = durationStr(
          (node.attributes.duration as string) || '',
        );
        let start = durationStr((node.attributes.start as string) || '');
        if (!node.attributes.start && periods.length) {
          const previous = periods[periods.length - 1];
          start = previous.start + previous.duration;
        }
        periods.push({ start, duration });
      } else if (node.name === 'adaptationset') {
        currentAdaptation = node.attributes as Record<string, string>;
      } else if (node.name === 'representation') {
        const id = node.attributes.id as string;
        if (!seenIds.has(id)) {
          seenIds.add(id);
          const widthStr = node.attributes.width || currentAdaptation.width;
          const heightStr = node.attributes.height || currentAdaptation.height;
          const bwStr =
            node.attributes.bandwidth || currentAdaptation.bandwidth;
          const codecs = (node.attributes.codecs ||
            currentAdaptation.codecs) as string | undefined;
          const mimeType = (node.attributes.mimetype ||
            currentAdaptation.mimetype) as string | undefined;
          const contentType = (node.attributes.contenttype ||
            currentAdaptation.contenttype ||
            (mimeType ? mimeType.split('/')[0] : undefined)) as
            string | undefined;
          const frStr = (node.attributes.framerate ||
            node.attributes.maxframerate ||
            currentAdaptation.framerate ||
            currentAdaptation.maxframerate) as string | undefined;

          const width = widthStr ? parseInt(widthStr as string, 10) : undefined;
          const height = heightStr
            ? parseInt(heightStr as string, 10)
            : undefined;
          const bandwidth = bwStr ? parseInt(bwStr as string, 10) : undefined;
          let frameRate: number | undefined;
          if (frStr) {
            if (frStr.includes('/')) {
              const [n, d] = frStr.split('/').map(Number);
              frameRate = n / d;
            } else {
              frameRate = parseFloat(frStr);
            }
          }

          variants.push({
            id,
            index: variants.length,
            bandwidth: isNaN(bandwidth as number) ? undefined : bandwidth,
            width: isNaN(width as number) ? undefined : width,
            height: isNaN(height as number) ? undefined : height,
            resolution:
              width && height && !isNaN(width) && !isNaN(height)
                ? `${width}x${height}`
                : undefined,
            codecs,
            frameRate: isNaN(frameRate as number) ? undefined : frameRate,
            contentType,
          });
        }
      }
    };
    variantParser.onclosetag = (name) => {
      if (name === 'adaptationset') {
        currentAdaptation = {};
      }
    };
    variantParser.write(xml).close();

    if (this.destroyed) {
      return null;
    }

    return { variants, isStatic, publishTime, utcTimings, periods };
  }

  private _parseMPD(xml: string, callback: (err?: Error | null) => void): void {
    const extracted = this._extractVariants(xml, callback);
    if (!extracted) {
      return;
    }
    const { variants, isStatic, publishTime, utcTimings, periods } = extracted;
    let ended = false;

    for (const variant of variants) {
      this.emit('variant', variant);
    }

    const directTiming = utcTimings.find((timing) =>
      /^urn:mpeg:dash:utc:direct:/.test(timing.schemeIdUri),
    );
    let clockOffset = 0;
    if (directTiming) {
      const serverTime = Date.parse(directTiming.value);
      if (!isNaN(serverTime)) {
        clockOffset = serverTime - Date.now();
      }
    } else if (publishTime) {
      const nowMs = Date.now();
      const skew = Math.abs(publishTime - nowMs);
      if (skew > 60000 && skew <= 86400000) {
        clockOffset = publishTime - nowMs;
      }
    }
    const now = (): number => Date.now() + clockOffset;

    let chosen: Variant | undefined;
    if (this._variantSelector) {
      try {
        chosen = this._variantSelector(variants);
      } catch (err) {
        this.destroy(err as Error);
        callback();
        return;
      }
      if (!chosen) {
        this.emit('endlist');
        this.emit('end');
        callback();
        return;
      }
    } else {
      chosen = selectVariant(variants, this._targetFilter);
    }
    if (!chosen) {
      if (isStatic) {
        this.emit('endlist');
      }
      const filterDesc =
        typeof this._targetFilter === 'function'
          ? `${this._targetFilter}`
          : this._targetFilter;
      this.destroy(new Error(`Representation '${filterDesc}' not found`));
      callback();
      return;
    }

    const targetID = chosen.id;
    let lastTag: string | null = null;
    let treeLevel = 0;
    let isTarget = false;
    let availabilityStartTime: number | undefined;
    let mpdDuration = 0;
    let timeShiftBufferDepth = 0;
    let suggestedPresentationDelay = 0;
    let maxSegmentDuration = 0;
    let minBufferTime = 0;
    let periodStart = 0;
    let periodDuration = 0;
    let periodDurationExplicit = 0;
    let periodIndex = -1;
    let skipPeriod = false;

    const baseURLs: string[] = [];
    const templates: (SegmentTemplateInfo | undefined)[] = [];
    const timelines: (TimelineEntry[] | undefined)[] = [];
    const segmentLists: (SegmentListInfo | undefined)[] = [];
    const segmentBases: (SegmentBaseInfo | undefined)[] = [];
    const initializations: (Initialization | undefined)[] = [];

    const resetLevel = (level: number): void => {
      baseURLs[level] = '';
      templates[level] = undefined;
      timelines[level] = undefined;
      segmentLists[level] = undefined;
      segmentBases[level] = undefined;
      initializations[level] = undefined;
    };

    const getTemplate = (level: number): SegmentTemplateInfo | undefined => {
      let result: SegmentTemplateInfo | undefined;
      for (let i = 1; i <= level; i++) {
        const template = templates[i];
        if (template) {
          result = mergeDefined(result, template);
        }
      }
      return result;
    };

    const getList = (level: number): SegmentListInfo | undefined => {
      let result: SegmentListInfo | undefined;
      for (let i = 1; i <= level; i++) {
        const list = segmentLists[i];
        if (list) {
          result = mergeDefined(result, list);
          if (list.segmentURLs.length) {
            result.segmentURLs = list.segmentURLs;
          }
        }
      }
      return result;
    };

    const getBase = (level: number): SegmentBaseInfo | undefined => {
      let result: SegmentBaseInfo | undefined;
      for (let i = 1; i <= level; i++) {
        const base = segmentBases[i];
        if (base) {
          result = mergeDefined(result, base);
        }
      }
      return result;
    };

    const getInitialization = (level: number): Initialization | undefined => {
      for (let i = level; i >= 1; i--) {
        if (initializations[i]) {
          return initializations[i];
        }
      }
      return undefined;
    };

    const hasDirectMedia = (level: number): boolean =>
      !!baseURLs[level] && !baseURLs[level].endsWith('/');

    const getTimeline = (level: number): TimelineEntry[] | undefined => {
      for (let i = level; i >= 1; i--) {
        if (timelines[i]?.length) {
          return timelines[i];
        }
      }
      return undefined;
    };

    type TemplatePart = string | { isNumber: boolean; width: number };
    const staticTemplateValues: Record<string, string | number | undefined> = {
      RepresentationID: targetID,
      Bandwidth: chosen.bandwidth,
    };

    const compileTemplate = (
      str: string,
    ): ((number: number, time?: number) => string) => {
      const parts: TemplatePart[] = [];
      let lastIndex = 0;
      const re = /\$(?:(\w+)(?:%0(\d+)d)?)?\$/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(str)) !== null) {
        if (match.index > lastIndex) {
          parts.push(str.slice(lastIndex, match.index));
        }
        const key = match[1];
        const width = match[2] ? parseInt(match[2], 10) : 0;
        if (!key) {
          parts.push('$');
        } else if (key === 'Number' || key === 'Time') {
          parts.push({ isNumber: key === 'Number', width });
        } else {
          parts.push(padTemplateValue(`${staticTemplateValues[key]}`, width));
        }
        lastIndex = re.lastIndex;
      }
      if (lastIndex < str.length) {
        parts.push(str.slice(lastIndex));
      }
      return (number: number, time?: number): string => {
        let out = '';
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          out +=
            typeof part === 'string'
              ? part
              : padTemplateValue(
                  `${part.isNumber ? number : time}`,
                  part.width,
                );
        }
        return out;
      };
    };

    const expandTimeline = (
      entries: TimelineEntry[],
      timescale: number,
      presentationTimeOffset: number,
    ): { time: number; duration: number }[] => {
      const segments: { time: number; duration: number }[] = [];
      let segTime = 0;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const duration = entry.duration;
        if (!duration || duration <= 0) {
          continue;
        }
        let count: number;
        const start = entry.time ?? segTime;
        if (entry.repeat === -1) {
          const next = entries[i + 1];
          let endUnits: number | undefined;
          const nextTime = next?.time;
          if (isSet(nextTime)) {
            endUnits = nextTime;
          } else if (periodDuration) {
            endUnits =
              (periodDuration * timescale) / 1000 + presentationTimeOffset;
          }
          count =
            endUnits === undefined
              ? 1
              : Math.max(1, Math.ceil((endUnits - start) / duration));
        } else {
          count =
            (entry.repeat === undefined || isNaN(entry.repeat)
              ? 0
              : entry.repeat) + 1;
        }
        segTime = start;
        for (let n = 0; n < count; n++) {
          segments.push({
            time: segTime,
            duration: (duration / timescale) * 1000,
          });
          segTime += duration;
        }
      }
      return segments;
    };

    const getDurationTemplateRange = (
      segmentDuration: number,
      maxCount: number,
      template: SegmentTemplateInfo,
    ): { first: number; count: number } => {
      if (isStatic) {
        return { first: 0, count: maxCount };
      }
      if (availabilityStartTime === undefined) {
        return { first: 0, count: maxCount || 1 };
      }
      const elapsed =
        now() -
        suggestedPresentationDelay -
        availabilityStartTime -
        periodStart;
      if (elapsed <= 0) {
        return { first: 0, count: 0 };
      }
      const availabilityOffset = (template.availabilityTimeOffset ?? 0) * 1000;
      const availableElapsed = elapsed + availabilityOffset;
      const window = timeShiftBufferDepth || elapsed;
      const first = Math.max(
        0,
        Math.floor(Math.max(0, availableElapsed - window) / segmentDuration),
      );
      const last =
        template.availabilityTimeComplete === false
          ? Math.floor(availableElapsed / segmentDuration)
          : Math.floor(availableElapsed / segmentDuration) - 1;
      let count = Math.max(0, last - first + 1);
      if (maxCount) {
        count = Math.min(count, Math.max(0, maxCount - first));
      }
      return { first, count };
    };

    const emitInit = (
      level: number,
      seq: number,
      mediaURL: (target: string) => string,
      templateInitialization?: string,
    ): void => {
      const initialization = getInitialization(level);
      if (!templateInitialization && !initialization) {
        return;
      }
      const url = templateInitialization
        ? mediaURL(compileTemplate(templateInitialization)(seq))
        : mediaURL(initialization?.sourceURL || '');
      const item: Item = {
        url,
        seq,
        init: true,
        duration: 0,
      };
      if (initialization?.range) {
        item.range = initialization.range;
      }
      this.emit('item', item);
    };

    const emitSegments = (level: number): void => {
      const bases = baseURLs.slice(0, level + 1);
      const template = getTemplate(level);
      const list = getList(level);
      const base = getBase(level);
      const resolvedBase = bases.some(Boolean) ? resolveURI(bases, '') : '';
      const canFastJoin = !resolvedBase || resolvedBase.endsWith('/');
      const mediaURL = (target: string): string =>
        canFastJoin && SIMPLE_REL_PATH_RE.test(target)
          ? resolvedBase + target
          : resolveURI(bases, target);

      if (template?.media) {
        const timescale = template.timescale ?? 1;
        const startNumber = template.startNumber ?? 1;
        let number = startNumber;
        emitInit(level, number, mediaURL, template.initialization);
        const renderMedia = compileTemplate(template.media);
        const entries = getTimeline(level);
        if (entries?.length) {
          const segments = expandTimeline(
            entries,
            timescale,
            template.presentationTimeOffset ?? 0,
          );
          for (const segment of segments) {
            this.emit('item', {
              url: mediaURL(renderMedia(number, segment.time)),
              seq: isStatic ? number : segment.time,
              duration: segment.duration,
            });
            number++;
          }
        } else if (template.duration) {
          const segmentDuration = (template.duration / timescale) * 1000;
          const maxCount = periodDuration
            ? Math.ceil(periodDuration / segmentDuration)
            : 0;
          const { first, count } = getDurationTemplateRange(
            segmentDuration,
            maxCount,
            template,
          );
          let seq = startNumber + first;
          for (let n = 0; n < count; n++) {
            this.emit('item', {
              url: mediaURL(renderMedia(seq, undefined)),
              seq: seq++,
              duration: segmentDuration,
            });
          }
        }
        return;
      }

      if (list?.segmentURLs.length) {
        const timescale = list.timescale ?? 1;
        let seq = list.startNumber ?? 1;
        emitInit(level, seq, mediaURL);
        const entries = getTimeline(level);
        const segments = entries
          ? expandTimeline(entries, timescale, list.presentationTimeOffset ?? 0)
          : [];
        list.segmentURLs.forEach((segmentURL, index) => {
          const duration =
            segments[index]?.duration ??
            (list.duration ? (list.duration / timescale) * 1000 : 0);
          const item: Item = {
            url: mediaURL(segmentURL.media || ''),
            seq: seq++,
            duration,
          };
          if (segmentURL.mediaRange) {
            item.range = segmentURL.mediaRange;
          }
          this.emit('item', item);
        });
        return;
      }

      if (base) {
        const initialization = getInitialization(level);
        let seq = 1;
        emitInit(level, seq, mediaURL);
        let start: number | undefined;
        if (base.indexRange) {
          start = base.indexRange.end + 1;
        } else if (
          base.representationIndex?.range &&
          !base.representationIndex.sourceURL
        ) {
          start = base.representationIndex.range.end + 1;
        } else if (initialization?.range && !initialization.sourceURL) {
          start = initialization.range.end + 1;
        }
        const url = mediaURL('');
        if (url) {
          const item: Item = {
            url,
            seq: seq++,
            duration: base.duration
              ? (base.duration / (base.timescale ?? 1)) * 1000
              : periodDuration,
          };
          if (isSet(start)) {
            item.range = { start };
          }
          this.emit('item', item);
        }
        return;
      }

      if (hasDirectMedia(level)) {
        const url = mediaURL('');
        if (url) {
          this.emit('item', {
            url,
            seq: 1,
            duration: periodDuration,
          });
        }
      }
    };

    const onEnd = (): void => {
      ended = true;
      if (isStatic) {
        this.emit('endlist');
      }
      this.emit('end');
    };

    const segmentParser = sax.parser(false, { lowercase: true });
    segmentParser.onopentag = (node) => {
      switch (node.name) {
        case 'mpd': {
          availabilityStartTime = node.attributes.availabilitystarttime
            ? new Date(
                node.attributes.availabilitystarttime as string,
              ).getTime()
            : undefined;
          mpdDuration = durationStr(
            node.attributes.mediapresentationduration as string,
          );
          timeShiftBufferDepth = durationStr(
            node.attributes.timeshiftbufferdepth as string,
          );
          suggestedPresentationDelay = durationStr(
            node.attributes.suggestedpresentationdelay as string,
          );
          maxSegmentDuration = durationStr(
            node.attributes.maxsegmentduration as string,
          );
          minBufferTime = durationStr(node.attributes.minbuffertime as string);
          const minimumUpdatePeriod = durationStr(
            node.attributes.minimumupdateperiod as string,
          );
          const refresh =
            minimumUpdatePeriod ||
            (!isStatic ? maxSegmentDuration || minBufferTime : 0);
          if (refresh) {
            this.emit('targetduration', refresh);
          }
          break;
        }
        case 'period': {
          treeLevel = 1;
          resetLevel(treeLevel);
          baseURLs.length = treeLevel;
          periodIndex++;
          const periodInfo = periods[periodIndex]!;
          periodStart = periodInfo.start;
          periodDurationExplicit = periodInfo.duration;
          const nextPeriodStart = periods[periodIndex + 1]?.start;
          const inferredDuration =
            periodDurationExplicit ||
            (nextPeriodStart ?? periodStart) - periodStart;
          periodDuration =
            inferredDuration ||
            (mpdDuration ? Math.max(0, mpdDuration - periodStart) : 0);
          skipPeriod = false;
          if (!isStatic && typeof availabilityStartTime === 'number') {
            const presentationTime = now() - availabilityStartTime;
            const periodEnd = periodDurationExplicit
              ? periodStart + periodDurationExplicit
              : nextPeriodStart;
            if (periodStart > presentationTime) {
              skipPeriod = true;
            } else if (
              isSet(periodEnd) &&
              periodEnd <= presentationTime - timeShiftBufferDepth
            ) {
              skipPeriod = true;
            }
          }
          break;
        }
        case 'adaptationset':
          treeLevel++;
          resetLevel(treeLevel);
          baseURLs.length = treeLevel;
          break;
        case 'representation':
          treeLevel++;
          resetLevel(treeLevel);
          baseURLs.length = treeLevel;
          isTarget = `${node.attributes.id}` === `${targetID}`;
          break;
        case 'baseurl':
          lastTag = 'baseurl';
          break;
        case 'segmenttemplate':
          templates[treeLevel] = {
            initialization: node.attributes.initialization as
              string | undefined,
            media: node.attributes.media as string | undefined,
            timescale: parseOptionalInt(
              node.attributes.timescale as string | undefined,
            ),
            startNumber: parseOptionalInt(
              node.attributes.startnumber as string | undefined,
            ),
            duration: parseOptionalInt(
              node.attributes.duration as string | undefined,
            ),
            presentationTimeOffset: parseOptionalInt(
              node.attributes.presentationtimeoffset as string | undefined,
            ),
            ...parseSegmentAvailability(node.attributes),
          };
          break;
        case 'segmentlist':
          segmentLists[treeLevel] = {
            timescale: parseOptionalInt(
              node.attributes.timescale as string | undefined,
            ),
            duration: parseOptionalInt(
              node.attributes.duration as string | undefined,
            ),
            startNumber: parseOptionalInt(
              node.attributes.startnumber as string | undefined,
            ),
            presentationTimeOffset: parseOptionalInt(
              node.attributes.presentationtimeoffset as string | undefined,
            ),
            ...parseSegmentAvailability(node.attributes),
            segmentURLs: [],
          };
          break;
        case 'segmentbase': {
          const indexRange = parseByteRange(
            node.attributes.indexrange as string,
          );
          segmentBases[treeLevel] = {
            timescale: parseOptionalInt(
              node.attributes.timescale as string | undefined,
            ),
            duration: parseOptionalInt(
              node.attributes.duration as string | undefined,
            ),
            presentationTimeOffset: parseOptionalInt(
              node.attributes.presentationtimeoffset as string | undefined,
            ),
            ...parseSegmentAvailability(node.attributes),
            indexRange: indexRange ?? undefined,
          };
          break;
        }
        case 'representationindex': {
          const current = segmentBases[treeLevel];
          if (current) {
            current.representationIndex = {
              sourceURL: node.attributes.sourceurl as string | undefined,
              range:
                parseByteRange(node.attributes.range as string) ?? undefined,
            };
          }
          break;
        }
        case 'segmenttimeline':
          lastTag = 'segmenttimeline';
          break;
        case 's': {
          if (!timelines[treeLevel]) {
            timelines[treeLevel] = [];
          }
          timelines[treeLevel]!.push({
            duration: parseOptionalInt(node.attributes.d as string | undefined),
            repeat: parseOptionalInt(node.attributes.r as string | undefined),
            time: parseOptionalInt(node.attributes.t as string | undefined),
          });
          break;
        }
        case 'initialization': {
          initializations[treeLevel] = {
            sourceURL: node.attributes.sourceurl as string | undefined,
            range: parseByteRange(node.attributes.range as string) ?? undefined,
          };
          break;
        }
        case 'segmenturl': {
          segmentLists[treeLevel]?.segmentURLs.push({
            media: node.attributes.media as string | undefined,
            mediaRange:
              parseByteRange(node.attributes.mediarange as string) ?? undefined,
          });
          break;
        }
      }
    };

    segmentParser.onclosetag = (tagName) => {
      if (tagName === 'representation') {
        if (isTarget && !skipPeriod) {
          const template = getTemplate(treeLevel);
          const list = getList(treeLevel);
          const base = getBase(treeLevel);
          const initialization = getInitialization(treeLevel);
          const externalOnly =
            !!base?.representationIndex?.sourceURL &&
            !base.indexRange &&
            !base.duration &&
            !initialization;
          const directMedia =
            hasDirectMedia(treeLevel) &&
            !template?.media &&
            !list?.segmentURLs.length &&
            !base;
          const hasContent =
            !!template?.media ||
            !!list?.segmentURLs.length ||
            (!!base && !externalOnly) ||
            directMedia;
          if (hasContent) {
            const config = template?.media
              ? template
              : list?.segmentURLs.length
                ? list
                : base;
            const timescale = config?.timescale ?? 1;
            const presentationTimeOffset = config?.presentationTimeOffset ?? 0;
            this.emit(
              'starttime',
              (availabilityStartTime ?? 0) +
                periodStart -
                (presentationTimeOffset / timescale) * 1000,
            );
            emitSegments(treeLevel);
          }
        }
        isTarget = false;
        resetLevel(treeLevel);
        baseURLs.length = treeLevel;
        treeLevel--;
      } else if (tagName === 'adaptationset' || tagName === 'period') {
        resetLevel(treeLevel);
        baseURLs.length = treeLevel;
        treeLevel--;
      }
    };

    segmentParser.ontext = (text) => {
      if (lastTag === 'baseurl') {
        baseURLs[treeLevel] = text.trim();
        lastTag = null;
      }
    };

    segmentParser.write(xml).close();
    if (!ended) {
      onEnd();
    }
    callback();
  }
}
