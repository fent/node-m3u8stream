import assert from 'node:assert/strict';
import m3u8stream from '../dist/index';

interface SmokeCase {
  name: string;
  url: string;
  inspectOnly?: boolean;
}

const cases: SmokeCase[] = [
  {
    name: 'HLS VOD (TS) - Mux Big Buck Bunny',
    url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
  },
  {
    name: 'HLS VOD (TS) - Apple TS example',
    url: 'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_ts/master.m3u8',
  },
  {
    name: 'HLS VOD (fMP4) - Apple fMP4 example',
    url: 'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8',
  },
  {
    name: 'HLS VOD (fMP4) - Unified Streaming',
    url: 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8',
  },
  {
    name: 'HLS encrypted - oceans AES-128',
    url: 'https://playertest.longtailvideo.com/adaptive/oceans_aes/oceans_aes.m3u8',
  },
  {
    name: 'DASH VOD - DASH-IF Big Buck Bunny',
    url: 'https://dash.akamaized.net/akamai/bbb_30fps/bbb_30fps.mpd',
  },
  {
    name: 'DASH VOD - Envivio',
    url: 'https://dash.akamaized.net/envivio/EnvivioDash3/manifest.mpd',
  },
  {
    name: 'DASH VOD - Shaka Angel One',
    url: 'https://storage.googleapis.com/shaka-demo-assets/angel-one/dash.mpd',
  },
  {
    name: 'DASH VOD (fMP4) - Unified Streaming',
    url: 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.mpd',
  },
  {
    name: 'DASH on-demand single-file - Sony',
    url: 'https://dash.akamaized.net/dash264/TestCases/1a/sony/SNE_DASH_SD_CASE1A_REVISED.mpd',
    inspectOnly: true,
  },
  {
    name: 'DASH live - DASH-IF livesim',
    url: 'https://livesim.dashif.org/livesim/testpic_2s/Manifest.mpd',
  },
  {
    name: 'DASH live - DASH-IF livesim2',
    url: 'https://livesim2.dashif.org/livesim2/testpic_2s/Manifest.mpd',
  },
  {
    name: 'DASH live (timeline) - DASH-IF SegmentTimeline',
    url: 'https://livesim.dashif.org/livesim/segtimeline_1/testpic_2s/Manifest.mpd',
  },
  {
    name: 'DASH live (multi-period) - DASH-IF multi-period',
    url: 'https://livesim.dashif.org/livesim/periods_60/testpic_2s/Manifest.mpd',
  },
];

const readOneMediaSegment = (url: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const stream = m3u8stream(url);
    let mediaSegments = 0;
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      stream.end();
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };
    const timer = setTimeout(
      () => finish(new Error('Timed out waiting for a media segment')),
      20000,
    );
    stream.on('segment', (segment) => {
      if (segment.duration > 0) {
        mediaSegments++;
        finish();
      }
    });
    stream.on('error', (err) => finish(err));
    stream.on('end', () => {
      finish(
        mediaSegments > 0
          ? undefined
          : new Error('Ended before a media segment was downloaded'),
      );
    });
    stream.on('data', () => undefined);
  });

describe('live stream smoke tests', () => {
  for (const testCase of cases) {
    it(testCase.name, async () => {
      if (testCase.inspectOnly) {
        const info = await m3u8stream.inspect(testCase.url);
        assert.ok(info.variants.length > 0 || info.media.length > 0);
        return;
      }
      await readOneMediaSegment(testCase.url);
    });
  }
});
