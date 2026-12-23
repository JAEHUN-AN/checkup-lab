// 동기 복제가 예약 한 건을 얼마나 늦추는지 잰다. 비동기와 동기를 짧게 번갈아 재서, 노트북의 다른 일처럼 천천히 변하는 잡음이 양쪽에 똑같이 들어가게 한다.
// 짝마다 순서를 뒤집는다(비동기→동기, 동기→비동기). 앱은 다시 띄우지 않는다: 두 모양의 앱 설정이 같다.
// PDF 는 넣지 않는다. PDF 가 앱 CPU 를 거의 다 쓰면 몇 ms 의 차이가 묻힌다.
// 먼저 node deploy/v3.mjs workers monolith-2 와 db async(또는 sync)가 되어 있어야 한다.
// 사용: node load/sync-cost.mjs [짝의 수=8] [한 번의 초=20]
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { call, other, pause, primary, waitHealthy } from './pg.mjs';

const [pairs = 8, seconds = 20] = process.argv.slice(2).map(Number);
const env = execFileSync('kubectl', ['--context', 'k3d-checkup', '-n', 'checkup', 'get', 'deployment', 'monolith', '-o', 'jsonpath={.status.readyReplicas} {.spec.template.spec.containers[0].env[?(@.name=="DB_OPTIONS")].value}'], { encoding: 'utf8' });
if (!/^2 .*socketTimeout/.test(env)) throw new Error(`모놀리스 2개가 DB 둘(async 또는 sync)에 붙어 있어야 합니다: ${env}`);

function k6(sec, level) {
  const r = spawnSync('docker', ['compose', 'run', '--rm', '-T', '-e', `LEVEL=${level}`, '-e', `DURATION_SEC=${sec}`, '-e', 'PDF_RATE=0', '-e', 'PDF_FLOW=queue', '-e', 'BASE_URL=http://k3d-checkup-server-0', 'k6',
    'k6 run --quiet --log-output=stdout --log-format=raw /load/scenario.js'], { encoding: 'utf8', maxBuffer: 1 << 26 });
  const line = r.stdout.match(/^RESULT (.*)$/m);
  if (!line) throw new Error(`부하 도구가 결과를 내지 못했습니다\n${r.stdout}\n${r.stderr}`.slice(0, 3000));
  return JSON.parse(line[1]);
}
function mode(sync) {
  if (!call(primary(), 'config', { method: 'PATCH', body: { synchronous_mode: sync } })?.ttl) throw new Error('Patroni 설정을 바꾸지 못했습니다');
  waitHealthy(sync);
  pause(1500);
}
const median = (list) => { const s = [...list].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const before = call(primary(), 'config').synchronous_mode === true, main = primary(), rows = [];
console.log(`주인 ${main}, 대기 ${other(main)}. 앱을 데운다 (30초)`);
k6(30, 'busy');
try {
  for (let i = 0; i < pairs; i++) {
    const pair = {};
    for (const sync of i % 2 ? [true, false] : [false, true]) {
      mode(sync);
      const r = k6(seconds, 'busy');
      pair[sync ? 'sync' : 'async'] = { booking: r.booking, slots: r.slots, failed: r.failed, dropped: r.dropped };
    }
    rows.push(pair);
    const f = (m) => `예약 50% ${pair[m].booking.p50.toFixed(1)} 95% ${pair[m].booking.p95.toFixed(1)}, 조회 50% ${pair[m].slots.p50.toFixed(1)}`;
    console.log(`${i + 1}번째 짝: 비동기 ${f('async')} | 동기 ${f('sync')} | 실패 ${pair.async.failed + pair.sync.failed}`);
  }
} finally { mode(before); }
const diff = (kind, q) => rows.map((p) => p.sync[kind][q] - p.async[kind][q]);
const out = { at: new Date().toISOString(), pairs, seconds, primary: [main, primary()], rows,
  summary: Object.fromEntries([['booking', 'p50'], ['booking', 'p95'], ['slots', 'p50'], ['slots', 'p95']].map(([k, q]) => [`${k}.${q}`, {
    async: median(rows.map((p) => p.async[k][q])), sync: median(rows.map((p) => p.sync[k][q])), diff: median(diff(k, q)), diffMin: Math.min(...diff(k, q)), diffMax: Math.max(...diff(k, q)) }])) };
const file = `results/sync-cost-${new Date(Date.now() + 9 * 3600e3).toISOString().replace(/[-:T]/g, '').slice(0, 12).replace(/^(\d{8})/, '$1-')}.json`;
writeFileSync(file, JSON.stringify(out, null, 1));
for (const [name, s] of Object.entries(out.summary)) console.log(`${name.padEnd(12)} 비동기 ${s.async.toFixed(2)}ms → 동기 ${s.sync.toFixed(2)}ms, 짝마다의 차이 중앙값 ${s.diff.toFixed(2)}ms (${s.diffMin.toFixed(2)} ~ ${s.diffMax.toFixed(2)})`);
console.log(`저장: ${file}`);
