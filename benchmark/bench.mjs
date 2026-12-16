import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withCodSpeed } from '@codspeed/tinybench-plugin';
import { Bench } from 'tinybench';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const m3u8Parser = require(
  path.resolve(__dirname, '../dist/m3u8-parser.js'),
).default;
const DashMPDParser = require(
  path.resolve(__dirname, '../dist/dash-mpd-parser.js'),
).default;

const playlistsDir = path.resolve(__dirname, '../test/playlists');
const exampleMpd = fs.readFileSync(
  path.join(playlistsDir, 'example.mpd'),
  'utf8',
);
const facebookMpd = fs.readFileSync(
  path.join(playlistsDir, 'facebook.mpd'),
  'utf8',
);

// Build realistic large HLS VOD, HLS master, and DASH SegmentTemplate fixtures.
const hlsVodLines = [
  '#EXTM3U',
  '#EXT-X-VERSION:4',
  '#EXT-X-TARGETDURATION:6',
  '#EXT-X-MEDIA-SEQUENCE:100',
  '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key.bin",IV=0x00000000000000000000000000000001',
  '#EXT-X-MAP:URI="https://cdn.example.com/init.mp4",BYTERANGE="720@0"',
];
for (let i = 0; i < 500; i++) {
  hlsVodLines.push(`#EXTINF:6.006,`);
  hlsVodLines.push(`#EXT-X-BYTERANGE:1048576@${720 + i * 1048576}`);
  hlsVodLines.push(`https://cdn.example.com/video/seg-${i}.ts`);
}
hlsVodLines.push('#EXT-X-ENDLIST');
const hlsVod = hlsVodLines.join('\n');

const hlsMasterLines = ['#EXTM3U', '#EXT-X-VERSION:4'];
for (let i = 0; i < 12; i++) {
  hlsMasterLines.push(
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Track ${i}",LANGUAGE="en",DEFAULT=${i === 0 ? 'YES' : 'NO'},AUTOSELECT=YES,URI="audio-${i}.m3u8"`,
  );
}
for (let i = 0; i < 12; i++) {
  const bw = 500000 + i * 500000;
  const h = 240 + i * 90;
  const w = Math.round((h * 16) / 9);
  hlsMasterLines.push(
    `#EXT-X-STREAM-INF:BANDWIDTH=${bw},RESOLUTION=${w}x${h},FRAME-RATE=30.000,CODECS="avc1.640028,mp4a.40.2",AUDIO="audio"`,
  );
  hlsMasterLines.push(`variant-${i}/index.m3u8`);
}
const hlsMaster = hlsMasterLines.join('\n');

const dashTemplateMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD type="static" mediaPresentationDuration="PT3000S" minBufferTime="PT2S">
  <BaseURL>https://cdn.example.com/dash/</BaseURL>
  <Period id="0" duration="PT3000S">
    <AdaptationSet mimeType="video/mp4" codecs="avc1.640028">
      <SegmentTemplate timescale="1000" duration="6000" startNumber="1"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$/seg-$Number%05d$.m4s" />
      <Representation id="v360" bandwidth="800000" width="640" height="360" frameRate="30" />
      <Representation id="v720" bandwidth="2500000" width="1280" height="720" frameRate="30" />
      <Representation id="v1080" bandwidth="5000000" width="1920" height="1080" frameRate="60" />
    </AdaptationSet>
  </Period>
</MPD>`;

const parseM3u8 = (input) => {
  const parser = new m3u8Parser();
  let count = 0;
  parser.on('item', () => {
    count++;
  });
  parser.end(input);
  return count;
};

const parseDash = (input, targetId) => {
  const parser = new DashMPDParser(targetId);
  let count = 0;
  parser.on('item', () => {
    count++;
  });
  parser.end(input);
  return count;
};

const useCodSpeed = process.argv.includes('--codspeed');
const bench = useCodSpeed
  ? withCodSpeed(new Bench())
  : new Bench({ time: 200 });

bench.add('m3u8: 500-segment VOD playlist', () => parseM3u8(hlsVod));
bench.add('m3u8: master playlist (12 variants + 12 media)', () =>
  m3u8Parser.parseMaster(hlsMaster),
);
bench.add('dash: example.mpd', () => parseDash(exampleMpd));
bench.add('dash: facebook.mpd', () => parseDash(facebookMpd));
bench.add('dash: 500-segment SegmentTemplate VOD', () =>
  parseDash(dashTemplateMpd, 'v1080'),
);

await bench.run();
console.table(bench.table());
