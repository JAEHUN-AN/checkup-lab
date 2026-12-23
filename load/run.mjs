// 같은 부하를 여러 번 걸고 편차를 본다.
// 사용: node load/run.mjs busy            (3번, 60초씩. 예열을 포함해 약 6~8분)
//       VERSION=v2 node load/run.mjs storm   (v2 = PDF 를 접수하고 전용 작업자가 만든다. 작업자 수는 PDF_WORKERS)
//       VERSION=v3 node load/run.mjs storm   (v3 = 서비스로 나눠 k3d 에 띄운 것. 먼저 node deploy/v3.mjs up)
//       VERSION=v2x2 …                       (모놀리스를 k3d 에 2개. 먼저 node deploy/v3.mjs workers monolith-2)
//       VERSION=v4-fixed | v4-auto …         (작업자를 작은 파드 3개로 고정 | 대기열을 보고 1~3개. 먼저 node deploy/v3.mjs workers small-3 | auto)
//       EVENT=db-down-20@15 …                (부하 15초째에 DB 를 20초 동안 죽인다. 쓸 수 있는 사고는 load/event.mjs 에 있다)
//       DB_SHAPE=async | sync …              (DB 를 둘로 띄운 것. 먼저 node deploy/v3.mjs db async | sync)
//       DRAIN_WAIT_SEC=1500 … --seconds 600  (밀린 PDF 를 기다려 줄 시간. 기본 300초)
//       node load/run.mjs normal --runs 1 --seconds 30
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, freemem } from 'node:os';
import { between, outsideStat, snapshot, watchSpeed } from './host.mjs';
import { box, primary, waitHealthy } from './pg.mjs';

const [level = 'normal', ...rest] = process.argv.slice(2);
const opt = (name, def) => Number(rest[rest.indexOf(`--${name}`) + 1] && rest.includes(`--${name}`) ? rest[rest.indexOf(`--${name}`) + 1] : def);
const runs = opt('runs', 3), seconds = opt('seconds', 60), warmup = opt('warmup', 1), warmMax = opt('warm-max', 10);      // warm-max: 예열을 몇 번까지 하는가(한 번에 25초)
const version = process.env.VERSION || 'v1';
const split = /^v[34]/.test(version);                     // 서비스로 나눈 것 (v4 = 작업자를 작은 파드로 나누거나 자동으로 늘리는 것)
const k8s = split || version === 'v2x2';                  // k3d 에 띄운 것 (v2x2 = 모놀리스 2개)
const auto = version === 'v4-auto';                       // 대기열 길이로 작업자 수를 바꾸는 것. 시험마다 1개로 줄어든 뒤 시작한다
const dbShape = process.env.DB_SHAPE ?? 'one', two = dbShape !== 'one';      // DB 를 둘로 띄웠는가
const DB_BOXES = two ? ['pg1', 'pg2', 'etcd'] : ['db'];
const queue = version.startsWith('v2') || k8s;             // PDF 를 접수하고 나중에 받는 흐름
process.env.DB_WAIT_MS ??= version.startsWith('v2') ? '2000' : '30000';
process.env.PDF_MODE = version.startsWith('v2') ? 'queue' : 'inline';      // compose.yaml 이 읽어 모놀리스에 넘긴다
const APP_NODE = 'k3d-checkup-agent-0', DEPLOYMENTS = split ? ['booking', 'result-api', 'pdf-worker', 'notification'] : ['monolith'];
const BASE = k8s ? 'http://127.0.0.1:8200' : 'http://127.0.0.1:8100';      // 이 PC 에서 앱을 부르는 주소
const PROBE = `${BASE}/hospitals/1/slots?date=2027-01-05`;
const DB = split ? { booking: 'booking', result: 'result', notify: 'notify' } : { booking: 'checkup', result: 'checkup', notify: 'checkup' };      // v3 는 서비스마다 DB 가 다르다

// Docker 가 바쁠 때 잠깐 답하지 못하는 일이 있다(500 오류). 그런 오류만 몇 번 다시 시도한다
const TRANSIENT = /500 Internal Server Error|error during connect|context deadline exceeded|TLS handshake timeout|connection refused|i\/o timeout|ServiceUnavailable|EOF/i;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function command(cmd, args) {
  for (let attempt = 1; ; attempt++) {
    try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 }); }
    catch (e) { if (attempt >= 4 || !TRANSIENT.test(`${e.stderr ?? ''} ${e.message}`)) throw e; pause(2000 * attempt); }
  }
}
const docker = (...args) => command('docker', args);
const sql = (q, db = DB.booking, on = two ? primary() : 'db') => docker('exec', box(on), 'psql', '-U', 'checkup', '-d', db, '-qAtc', q).trim();      // 둘이면 지금 주인에게 묻는다
const kubectl = (...args) => command('kubectl', ['--context', 'k3d-checkup', '-n', 'checkup', ...args]);
// 시험 밖의 다른 작업이 이만큼 쓰면 그 회차는 방해받은 것으로 본다. 조용한 묶음을 돌려 본 뒤 실제 값에 맞춰 다시 정한다
// 윈도우 쪽은 부하를 걸기만 해도 오른다(바쁨 0~0.5코어, 폭주 1.3코어, 2026-12-22 밤 조용할 때). 그래서 그보다 넉넉히 잡는다
const LIMIT = { others: 0.3, ubuntu: 0.3, windowsOverQuiet: 2.0, freeGB: 0.8 };
const usage = (text) => ({ cpu: Number(text.match(/usage_usec (\d+)/)[1]) / 1e6, periods: Number(text.match(/nr_periods (\d+)/)[1]), throttled: Number(text.match(/nr_throttled (\d+)/)[1]) });
// v3 의 앱 CPU 는 앱 파드가 모두 도는 노드 하나의 사용량이다(쿠버네티스 자체가 쓰는 몫도 들어간다)
const databases = () => Object.fromEntries(DB_BOXES.map((b) => [b, cpu(b)]));
/** DB 쪽이 실제로 쥐고 있는 메모리(MB). 비울 수 있는 파일 캐시는 뺀다 */
const dbMemory = () => Object.fromEntries(DB_BOXES.map((b) => {
  const stat = cgroup(b, 'memory.stat'), of = (k) => Number(stat.match(new RegExp(`^${k} (\\d+)`, 'm'))[1]);
  return [b, Math.round((of('anon') + of('shmem')) / 2 ** 20)];
}));
const cgroup = (service, file) => (service === 'etcd' ? outsideStat(box(service), file) : docker('exec', k8s && service === 'app' ? APP_NODE : box(service), 'cat', `/sys/fs/cgroup/${file}`));
const cpu = (service) => usage(cgroup(service, 'cpu.stat'));
/** v3: 파드별로 쓴 CPU 시간(초). 파드 이름을 같이 돌려줘야 측정 중에 바뀐 파드를 가릴 수 있다 */
function podCpu() {
  const out = {};
  if (!k8s) return out;
  for (const line of kubectl('get', 'pods', '-o', 'jsonpath={range .items[*]}{.metadata.name} {.metadata.labels.app\\.kubernetes\\.io/name}{"\\n"}{end}').trim().split('\n')) {
    const [pod, app] = line.split(' ');
    try { out[pod] = { app, cpu: usage(kubectl('exec', pod, '--', 'cat', '/sys/fs/cgroup/cpu.stat')).cpu }; } catch { /* 내려가는 중인 파드 */ }
  }
  return out;
}
/** 서비스별 코어 수. 측정 중에 새로 뜬 파드는 0부터 센다. 내려간 파드가 쓴 몫은 알 수 없어 빠지므로 그 서비스 이름을 따로 남긴다 */
function serviceCores(before, after, ran) {
  const cores = {}, replaced = new Set();
  for (const [pod, { app, cpu: used }] of Object.entries(after)) {
    const from = before[pod]?.cpu ?? 0;
    if (used < from) replaced.add(app);      // 파드는 그대로인데 컨테이너가 다시 떠서 0부터 셌다
    cores[app] = (cores[app] ?? 0) + (used < from ? used : used - from) / ran;
  }
  for (const [pod, { app }] of Object.entries(before)) if (!after[pod]) replaced.add(app);
  return { serviceCores: cores, replacedApps: [...replaced] };
}
const restarts = () => (k8s ? kubectl('get', 'pods', '-o', 'jsonpath={range .items[*]}{range .status.containerStatuses[*]}{.restartCount}{"\\n"}{end}{end}').trim().split('\n').reduce((a, n) => a + Number(n), 0) : 0);
const laptop = () => cpus().reduce((s, c) => ({ idle: s.idle + c.times.idle, all: s.all + Object.values(c.times).reduce((x, y) => x + y) }), { idle: 0, all: 0 });
const laptopUse = (a, b) => 1 - (b.idle - a.idle) / (b.all - a.all);      // 다른 프로그램까지 합친 노트북 전체 사용률
const freeGB = () => freemem() / 2 ** 30;

const sleep = (sec) => new Promise((r) => setTimeout(r, sec * 1000));
async function appReady() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(k8s ? PROBE : 'http://127.0.0.1:8101/actuator/health/readiness', { signal: AbortSignal.timeout(2000) })).ok) return; } catch { /* 아직 뜨는 중 */ }
    await sleep(1);
  }
  throw new Error('앱이 60초 안에 준비되지 않았습니다');
}
async function drained() {      // 남은 요청이 끝나야 예약 데이터를 비울 수 있다. 끝나지 않으면 앱이 무너진 것이다
  for (const end = Date.now() + 60_000; Date.now() < end;) {
    try {
      if (k8s) { if ((await fetch(PROBE, { signal: AbortSignal.timeout(2000) })).ok) return true; throw new Error('아직'); }
      const text = await (await fetch('http://127.0.0.1:8101/actuator/prometheus', { signal: AbortSignal.timeout(3000) })).text();
      if (Number(text.match(/tomcat_threads_busy_threads\{[^}]*8080"\} (\S+)/)[1]) === 0) return true;
    } catch { /* 지표도 답하지 못하는 상태 */ }
    await sleep(1);
  }
  return false;
}
function reset() {      // 매번 같은 상태에서 시작한다
  if (split) { sql('TRUNCATE booking, outbox'); sql('TRUNCATE pdf_job', DB.result); sql('TRUNCATE notification', DB.notify); }
  else sql('TRUNCATE notification, booking, pdf_job');
  sql('UPDATE slot SET booked = 0 WHERE booked > 0');
  sql('VACUUM (ANALYZE) slot');
  sql('CHECKPOINT');
}
const DRAIN_WAIT = Number(process.env.DRAIN_WAIT_SEC ?? 300);      // 밀린 PDF 를 기다려 줄 시간(초). 10분 폭주처럼 많이 쌓이는 시험에서 늘린다
/** v2·v3: 밀린 PDF 를 다 만들 때까지 기다리고(기본 최대 5분), 접수한 작업이 어떻게 끝났는지 DB 에서 센다 */
async function pdfJobs(loadEnd) {
  const open = () => Number(sql("SELECT count(*) FROM pdf_job WHERE status IN ('QUEUED', 'RUNNING')", DB.result));
  let left = open();
  for (const end = Date.now() + DRAIN_WAIT * 1000; left > 0 && Date.now() < end; left = open()) await sleep(2);
  const drainSeconds = (Date.now() - loadEnd) / 1000, took = 'extract(epoch FROM finished_at - requested_at)', ok = "FILTER (WHERE status = 'DONE')";
  const [accepted, done, failed, in1s, in60s, maxAttempts, p50, p95, max] = sql(`SELECT count(*), count(*) ${ok}, count(*) FILTER (WHERE status = 'FAILED'), `
    + `count(*) FILTER (WHERE status = 'DONE' AND ${took} <= 1), count(*) FILTER (WHERE status = 'DONE' AND ${took} <= 60), coalesce(max(attempts), 0), `
    + `coalesce(percentile_cont(0.5) WITHIN GROUP (ORDER BY ${took}) ${ok}, 0), coalesce(percentile_cont(0.95) WITHIN GROUP (ORDER BY ${took}) ${ok}, 0), coalesce(max(${took}) ${ok}, 0) FROM pdf_job`, DB.result)
    .split('|').map(Number);
  return { accepted, done, failed, left, in1s, in60s, maxAttempts, p50, p95, max, drainSeconds };
}
const prometheusUp = docker('ps', '-q', '--filter', 'name=checkup-lab-prometheus-1', '--filter', 'status=running').trim() !== '';      // 지표 화면을 띄워 뒀을 때만 결과를 보낸다
// 부하 도중에 일부러 내는 사고. 부하 도구가 도는 동안 이 스크립트는 멈춰 있으므로 따로 띄운 프로세스가 시간을 재서 실행한다
const [eventName, eventAt = 15] = (process.env.EVENT ?? '').split('@');
/** 사고 기록 파일의 이름을 돌려준다. 끝났는지는 child 로 본다 */
function scheduleEvent(file) {
  const child = spawn(process.execPath, ['load/event.mjs', eventName, String(eventAt), file], { stdio: 'ignore', windowsHide: true });
  return new Promise((resolve) => child.on('close', resolve));
}
/** DB 에 적힌 시각으로 1초마다 몇 건이 처리됐는지 센다. 부하를 시작한 때가 0초다 */
function perSecond(startedAt, until) {
  const count = (table, column, db, where = 'true') => {
    const out = Array(until + 1).fill(0);
    for (const line of sql(`SELECT floor(extract(epoch FROM ${column}) - ${(startedAt / 1000).toFixed(3)})::int s, count(*) FROM ${table} WHERE ${column} IS NOT NULL AND ${where} GROUP BY 1`, db).split('\n').filter(Boolean)) {
      const [s, n] = line.split('|').map(Number);
      if (s >= 0 && s <= until) out[s] = n;
    }
    return out;
  };
  return { booked: count('booking', 'created_at', DB.booking), ...(queue ? { accepted: count('pdf_job', 'requested_at', DB.result), finished: count('pdf_job', 'finished_at', DB.result, "status = 'DONE'") } : {}),
    notified: count('notification', 'sent_at', DB.notify) };
}
/** 0건인 초가 가장 길게 이어진 구간 */
function longestGap(series, from, to) {
  let best = { seconds: 0 }, start = -1;
  for (let s = from; s <= to + 1; s++) {
    if (s <= to && series[s] === 0) { if (start < 0) start = s; }
    else if (start >= 0) { if (s - start > best.seconds) best = { seconds: s - start, from: start }; start = -1; }
  }
  return best;
}
const pdfRate = process.env.PDF_RATE ?? '';   // 초당 PDF 건수만 바꿔 보고 싶을 때
function k6(sec, level) {
  const cmd = `k6 run --quiet --log-output=stdout --log-format=raw ${prometheusUp ? '-o experimental-prometheus-rw ' : ''}/load/scenario.js; cat /sys/fs/cgroup/cpu.stat`;
  const r = spawnSync('docker', ['compose', 'run', '--rm', '-T', ...(eventName ? ['-e', 'TRACE=1'] : []), '-e', `LEVEL=${level}`, '-e', `DURATION_SEC=${sec}`, '-e', `PDF_RATE=${pdfRate}`, '-e', `PDF_FLOW=${queue ? 'queue' : 'inline'}`, ...(k8s ? ['-e', 'BASE_URL=http://k3d-checkup-server-0'] : []), 'k6', cmd], { encoding: 'utf8', maxBuffer: 1 << 26 });
  const line = r.stdout.match(/^RESULT (.*)$/m);
  if (!line) throw new Error(`부하 도구가 결과를 내지 못했습니다\n${r.stdout}\n${r.stderr}`.slice(0, 3000));
  const trace = { B: [], P: [] };      // 확정이라고 답받은 예약과 접수된 PDF: [시각, 번호, 내용…]
  for (const m of r.stdout.matchAll(/^([BP]) ([\d ]+)$/gm)) trace[m[1]].push(m[2].trim().split(' ').map(Number));
  return { result: { ...JSON.parse(line[1]), k6: usage(r.stdout) }, trace };
}
/**
 * 확정이라고 답한 것을 DB 에 남은 것과 한 건씩 맞춰 본다.
 * lost: 답은 받았는데 DB 에 없다. reused: 그중 번호가 다른 사람에게 다시 나갔다. unanswered: DB 에는 있는데 답을 못 받았다
 */
function reconcile(answered, rows, startedAt) {
  const saved = new Map(rows.map((r) => r.split('|')).map(([id, ...rest]) => [id, rest.join('|')])), found = new Set(), lost = [];
  let reused = 0;
  for (const [at, id, ...rest] of answered) {
    const now = saved.get(String(id));
    if (now === rest.join('|')) found.add(String(id));
    else { lost.push((at - startedAt) / 1000); if (now !== undefined) reused++; }
  }
  return { answered: answered.length, lost: lost.length, lostFrom: lost.length ? Math.min(...lost) : undefined, lostTo: lost.length ? Math.max(...lost) : undefined, reused, unanswered: saved.size - found.size,
    lostPerSecond: lost.reduce((n, at) => ({ ...n, [Math.floor(at)]: (n[Math.floor(at)] ?? 0) + 1 }), {}) };
}
/** 답이 하나도 오지 않은 가장 긴 시간(초). 사용자가 느낀 끊긴 시간이다 */
function outage(answered, startedAt) {
  const at = answered.map(([t]) => (t - startedAt) / 1000).sort((x, y) => x - y);
  let best = { seconds: 0 };
  for (let i = 1; i < at.length; i++) if (at[i] - at[i - 1] > best.seconds) best = { seconds: at[i] - at[i - 1], from: at[i - 1], to: at[i] };
  return at.length && seconds - at.at(-1) > best.seconds ? { seconds: seconds - at.at(-1), from: at.at(-1) } : best;      // 끝까지 돌아오지 않았으면 to 가 없다
}

console.log(`${version} / ${level}: ${seconds}초씩 ${runs}번, 시작 전 여유 메모리 ${freeGB().toFixed(1)}GB${two ? `, DB 둘(${dbShape})` : ''}`);
const bothReady = () => waitHealthy(dbShape.startsWith('sync'));      // 앞 시험에서 죽인 쪽이 돌아와 따라잡아야 시작한다
if (freeGB() < 4) {      // 가상 머신이 파일 캐시로 쥐고 있는 메모리를 돌려받는다. 데우기 전에 하므로 재는 값에는 영향이 없다
  const before = freeGB();
  spawnSync('wsl.exe', ['-d', 'docker-desktop', 'sh', '-c', 'echo 1 > /proc/sys/vm/drop_caches; echo 1 > /proc/sys/vm/compact_memory'], { timeout: 40_000, stdio: 'ignore', windowsHide: true });
  await sleep(8);
  console.log(`메모리 돌려받기: 여유 ${before.toFixed(1)} → ${freeGB().toFixed(1)}GB`);
}
if (two) bothReady();
reset();      // 앞 시험이 남긴 작업(만드는 쪽을 죽이는 것일 수도 있다)을 지우고 띄운다
const reuse = k8s && process.env.REUSE_APP === '1';      // 바로 앞 시험에서 쓴 앱을 그대로 쓴다. 아직 데워져 있는지는 아래에서 잰다
if (reuse) console.log('앞 시험에서 데워진 앱을 이어서 쓴다');
else if (k8s) {      // 모든 서비스를 새로 띄워 앞 시험의 영향을 지운다
  kubectl('delete', 'pods', '-l', 'app.kubernetes.io/part-of=checkup', '--wait=true');      // 파드를 지우면 배포가 새로 만든다
  for (const name of DEPLOYMENTS) kubectl('rollout', 'status', `deployment/${name}`, '--timeout=300s');
} else docker('compose', 'up', '-d', '--no-deps', '--force-recreate', 'app');   // THREADS, DB_POOL 도 이때 적용된다
await appReady();
const env = Object.fromEntries(readFileSync('.env', 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const samplerEnv = { ...process.env, PROBE_URL: PROBE, ...(two ? { WATCH_PG: '1' } : {}), ...(k8s ? { METRICS_URL: '' } : {}),
  ...(split ? { WATCH_WORKERS: '1', RABBIT_URL: 'http://127.0.0.1:15672', RABBIT_AUTH: Buffer.from(`checkup:${env.RABBIT_PASSWORD}`).toString('base64') } : {}) };
reset();
// 자바는 오래 돌수록 빨라진다. 동시에 4건씩만 보내 밀리지 않게 데우고, PDF 한 건의 CPU 가 더 줄지 않으면 시작한다
const warmCosts = [], WARM_ENOUGH = 190;      // 모놀리스 2개는 네 번 데우면 146~176ms 였다(6단계)
while (warmup && warmCosts.length < warmMax) {
  const a = cpu('app'), { result: r } = k6(25, 'warm'), cost = ((cpu('app').cpu - a.cpu) / r.pdf.count) * 1000;
  const last = warmCosts.at(-1);
  warmCosts.push(cost);
  if (reuse && cost <= WARM_ENOUGH) break;
  if (last && cost > last * 0.95 && warmCosts.length >= 3) break;
}
console.log(`예열: PDF 한 건당 앱 CPU ${warmCosts.map((x) => x.toFixed(0)).join(' → ')}ms`);
if (queue && warmup && Number(sql("SELECT count(*) FROM pdf_job WHERE status = 'DONE'", DB.result)) === 0) throw new Error('예열하는 동안 PDF 가 한 건도 만들어지지 않았습니다. 작업자와 대기열을 확인하세요');
mkdirSync('results', { recursive: true });
const stamp = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
const name = `${version}${two ? `-db-${dbShape}` : ''}-${level}${pdfRate && `-pdf${pdfRate}`}${eventName && `-${eventName}`}-${stamp}`;
const results = [];
for (let i = 1; i <= runs; i++) {
  if (!(await drained())) throw new Error('앱이 남은 요청을 처리하지 못합니다');
  if (two) bothReady();
  reset();
  if (freeGB() < 0.7) { console.log(`중단: 여유 메모리 ${freeGB().toFixed(1)}GB. 다른 프로그램을 닫고 다시 실행하세요`); break; }
  const q0 = snapshot();
  await sleep(5);
  const hs = snapshot(), quiet = between(q0, hs);      // 부하를 걸기 전, 쉬는 상태에서 시험 밖이 쓰는 양
  const free = freeGB(), h = laptop(), p = podCpu(), t = Date.now(), a = cpu('app'), d = databases(), mainBefore = two ? primary() : undefined;
  if (process.env.WATCH_POOLS) spawn(process.execPath, ['load/pools.mjs', `results/${name}-${i}-pools.jsonl`, String(seconds + 30)], { stdio: 'ignore' });      // 앱의 DB 연결 풀도 적는다
  const timeline = `results/${name}-${i}.jsonl`, sampler = spawn(process.execPath, ['load/sample.mjs', timeline, process.env.DUMP_AT ?? ''], { stdio: 'ignore', env: samplerEnv });
  const eventFile = `results/${name}-${i}-event.jsonl`;
  const main = two ? primary() : 'db', c0 = Date.now(), vmNow = eventName ? Number(sql('SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint', DB.booking, main)) : 0, clockGap = vmNow - (c0 + Date.now()) / 2;      // 가상 머신 시계 - 이 PC 시계
  const eventDone = eventName ? scheduleEvent(eventFile) : undefined;
  const speedDone = watchSpeed();
  const { result: r, trace } = k6(seconds, level);
  const loadEnd = Date.now();
  const sec = (loadEnd - t) / 1000, a2 = cpu('app'), d2 = databases(), p2 = podCpu(), dbMB = dbMemory();
  const host = laptopUse(h, laptop());
  const he = snapshot(), speed = await speedDone();
  if (eventDone) await eventDone;      // 배포처럼 오래 걸리는 사고는 끝날 때까지 기다린다
  const recovered = await drained();
  const jobs = queue && recovered ? await pdfJobs(loadEnd) : undefined;
  const drainedAt = Date.now();
  if (auto) for (const end = Date.now() + 240_000; Date.now() < end && Number(kubectl('get', 'deployment', 'pdf-worker', '-o', 'jsonpath={.spec.replicas}')) > 1;) await sleep(3);      // 다시 1개로 줄어드는 때까지 기록한다
  sampler.kill();
  const log = k8s ? kubectl('logs', '-l', 'app.kubernetes.io/part-of=checkup', '--all-containers', '--prefix', '--tail=-1', '--max-log-requests=10', `--since=${Math.ceil((Date.now() - t) / 1000) + 2}s`) : docker('compose', 'logs', 'app'), errorLines = log.split('\n').filter((l) => / ERROR |OutOfMemoryError/.test(l)).length;
  if (!recovered || errorLines) { mkdirSync('results/evidence', { recursive: true }); writeFileSync(`results/evidence/${name}-${i}.log`, log); }
  const [over, gap] = sql("SELECT count(*) FILTER (WHERE booked > capacity) || ' ' || sum(booked) - (SELECT count(*) FROM booking WHERE status = 'BOOKED') FROM slot").split(' ').map(Number);
  // 예약한 만큼 알림이 남았는가. v3 는 메시지로 건너가므로 최대 30초 기다린다
  let notifyGap;
  for (const end = Date.now() + 30_000; ; await sleep(1)) {
    notifyGap = Number(sql('SELECT count(*) FROM booking')) - Number(sql('SELECT count(*) FROM notification', DB.notify));
    if (notifyGap === 0 || Date.now() > end) break;
  }
  // 무너지면 남은 요청 때문에 시험이 60초보다 길어진다. 부하 도구가 실제로 돈 시간으로 나눠야 코어 수가 맞다
  const ran = r.runMs / 1000;
  // 시험 밖에서 쓴 양. 부하 도구 컨테이너는 끝나면 사라지므로 따로 더한다
  const outside = between(hs, he, r.k6.cpu / (hs.vm && he.vm ? (he.vm.at - hs.vm.at) / 1000 : ran));
  let freeMin = free, freeMinAll = free;
  // 사고로 끊겼다 이어진 시험은 다시 이어질 때까지의 메모리만 따진다. 그 뒤에는 죽었던 DB 가 돌아와 제 파일을 모두 읽으면서 1GB 쯤 쓴다. 방해가 아니라 시험의 일부다
  const broke = eventName ? outage(trace.B, r.startedAt) : undefined, watchUntil = broke?.to !== undefined && broke.seconds >= 1 ? broke.to + 5 : Infinity;
  try {
    const free = readFileSync(timeline, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.freeGB !== undefined);
    freeMin = Math.min(freeMin, ...free.filter((x) => x.at <= watchUntil).map((x) => x.freeGB));
    freeMinAll = Math.min(freeMinAll, ...free.map((x) => x.freeGB));
  } catch { /* 기록이 없다 */ }
  const disturbed = [];
  if ((outside.others ?? 0) >= LIMIT.others) disturbed.push(`다른 컨테이너가 ${outside.others.toFixed(1)}코어를 썼다 (${outside.otherNames.join(', ')})`);
  if ((outside.ubuntu ?? 0) >= LIMIT.ubuntu) disturbed.push(`Ubuntu 배포판이 ${outside.ubuntu.toFixed(1)}코어를 썼다`);
  if (outside.windows !== undefined && quiet.windows !== undefined && outside.windows - quiet.windows >= LIMIT.windowsOverQuiet) disturbed.push(`윈도우 쪽 다른 프로그램이 ${outside.windows.toFixed(1)}코어를 썼다 (쉴 때 ${quiet.windows.toFixed(1)})`);
  if (freeMin < LIMIT.freeGB) disturbed.push(`여유 메모리가 ${freeMin.toFixed(1)}GB 까지 줄었다`);
  const used = (x, y, key) => (y[key] >= x[key] ? y[key] - x[key] : y[key]);      // 도중에 다시 뜬 컨테이너는 0부터 센다
  const dbEach = Object.fromEntries(DB_BOXES.map((b) => [b, used(d[b], d2[b], 'cpu') / ran]));
  const row = { ...r, wallSeconds: sec, freeGB: free, appCores: used(a, a2, 'cpu') / ran, dbCores: Object.values(dbEach).reduce((x, y) => x + y), dbEach, dbMB, dbShape, ...(two ? { primary: [mainBefore, primary()] } : {}), k6Cores: r.k6.cpu / ran,
    appThrottled: used(a, a2, 'throttled') / (used(a, a2, 'periods') || 1), overbooked: over, countGap: gap, recovered, laptop: host, timeline, errorLines, pdfJobs: jobs, notifyGap, restarts: restarts(), event: process.env.EVENT, outside, quiet, freeMin, freeMinAll, disturbed, speed,
    ...serviceCores(p, p2, ran) };
  if (split) {      // 작업자 파드 수의 변화와, 띄워 둔 만큼의 값(파드·초)
    let w = [];
    try { w = readFileSync(timeline, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.replicas !== undefined); } catch { /* 기록이 없다 */ }
    if (w.length) {
      const first = (f) => w.find(f)?.at, base = w[0].replicas, drainAt = (drainedAt - t) / 1000;
      const podSeconds = (until) => w.reduce((sum, x, k) => (x.at > until ? sum : sum + x.replicas * (Math.min(until, w[k + 1]?.at ?? x.at) - x.at)), 0);
      row.workers = { base, max: Math.max(...w.map((x) => x.replicas)), scaledAt: first((x) => x.replicas > base), ready: Object.fromEntries([2, 3].map((n) => [n, base >= n ? 0 : first((x) => x.ready >= n)])),
        backAt: base === 1 ? w.findLast((x) => x.replicas > 1)?.at : undefined, drainAt, podSeconds: podSeconds(drainAt), podSecondsAll: podSeconds(Infinity) };
    }
  }
  if (eventName) {
    const at = (t) => (t + clockGap - r.startedAt) / 1000;      // 이 PC 의 시각을 부하 시작 뒤 초로 바꾼다
    let steps = [];
    try { steps = readFileSync(eventFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((s) => ({ ...s, at: at(s.at), done: at(s.done) })); } catch { /* 사고 기록이 없다 */ }
    // 사고를 내는 명령이 실패하면 아무 일도 없던 시험이 된다. "끊김 0초" 라는 그럴듯한 값이 남으므로 결과로 쓰지 않는다
    const undone = steps.filter((s) => s.ok === false && s.label !== '다시 둘이 됨');
    if (!steps.length || undone.length) disturbed.push(`사고가 계획대로 나지 않았다 (${undone.map((s) => `${s.label}: ${String(s.note).trim().slice(0, 120)}`).join(' / ') || '기록이 없다'})`);
    const until = Math.max(seconds, Math.ceil((loadEnd + clockGap - r.startedAt) / 1000) + Math.ceil(jobs?.drainSeconds ?? 0)), series = perSecond(r.startedAt, until);
    const created = r.booking.ok - r.conflicts, saved = Number(sql('SELECT count(*) FROM booking'));      // 201 로 답한 예약과 DB 에 남은 예약
    const answers = Array(seconds + 1).fill(0);      // 1초마다 "확정" 이라고 답받은 예약 수
    for (const [t] of trace.B) { const s = Math.floor((t - r.startedAt) / 1000); if (s >= 0 && s <= seconds) answers[s]++; }
    row.fault = { steps, series: { ...series, answered: answers }, outage: outage(trace.B, r.startedAt),
      bookings: reconcile(trace.B, sql('SELECT id, patient_id, slot_id FROM booking').split('\n').filter(Boolean), r.startedAt),
      ...(queue ? { pdfs: reconcile(trace.P, sql('SELECT id, checkup_id FROM pdf_job', DB.result).split('\n').filter(Boolean), r.startedAt) } : {}),
      // 다시 둘이 된 뒤 두 DB 의 내용이 같은지
      ...(two ? (() => { waitHealthy(); const q = "SELECT count(*) || '/' || coalesce(sum(id), 0) FROM booking"; pause(500); return { copies: ['pg1', 'pg2'].map((b) => sql(q, DB.booking, b)) }; })() : {}),
      bookingGap: longestGap(series.booked, 2, seconds - 2), ...(queue ? { acceptGap: longestGap(series.accepted, 2, seconds - 2), pdfGap: longestGap(series.finished, 2, seconds - 2) } : {}),
      lostBookings: Math.max(0, created - saved), unansweredBookings: Math.max(0, saved - created),
      ...(jobs ? { lostPdf: Math.max(0, r.pdf.ok - jobs.accepted), unansweredPdf: Math.max(0, jobs.accepted - r.pdf.ok), redonePdf: Number(sql('SELECT count(*) FROM pdf_job WHERE attempts > 1', DB.result)) } : {}) };
  }
  results.push(row);
  const ms = (x) => x.p50 === undefined ? '없음' : `${x.p50.toFixed(0)}/${x.p95.toFixed(0)}/${x.p99.toFixed(0)}`;
  console.log(`${i}회: 응답 50/95/99% ms 예약 ${ms(r.booking)}, 조회 ${ms(r.slots)}, ${queue ? 'PDF 접수' : 'PDF'} ${ms(r.pdf)} | CPU 앱 ${row.appCores.toFixed(2)} DB ${row.dbCores.toFixed(2)} k6 ${row.k6Cores.toFixed(2)}코어, 앱 제한 걸림 ${(row.appThrottled * 100).toFixed(0)}%, 노트북 전체 ${(host * 100).toFixed(0)}% | 요청 ${r.total}, 실패 ${r.failed}, 못 보냄 ${r.dropped}, 겹친 예약 ${r.conflicts}, 앱 오류 로그 ${errorLines}줄 | 정원 초과 ${over}, 합계 차이 ${gap}, 알림 차이 ${notifyGap} | 여유 ${free.toFixed(1)}GB`);
  const done = (kind, label) => r.rate[kind] ? `${label} ${r[kind].ok}/${r.rate[kind] * seconds} (${((r[kind].ok / (r.rate[kind] * seconds)) * 100).toFixed(1)}%)` : '';
  console.log(`     예정한 요청 중 성공: ${done('booking', '예약')} ${done('slots', '조회')} ${done('pdf', queue ? 'PDF 접수' : 'PDF')}`);
  if (k8s) console.log(`     서비스별 CPU: ${Object.entries(row.serviceCores).map(([app, c]) => `${app} ${c.toFixed(2)}`).join(', ')}코어 | 파드 재시작 ${row.restarts}회`
    + (row.replacedApps.length ? ` | 측정 중 파드가 바뀐 서비스: ${row.replacedApps.join(', ')} (내려간 파드가 쓴 CPU 는 빠져 있다)` : '')
    );
  if (row.workers && row.workers.max > 1) {
    const k = row.workers, at = (x) => (x === undefined ? '-' : `${x.toFixed(0)}초`);
    console.log(`     작업자 파드: 시작 ${k.base}개, 최대 ${k.max}개${k.max > k.base ? ` | 늘리기 시작 ${at(k.scaledAt)}, 2개 준비 ${at(k.ready[2])}, 3개 준비 ${at(k.ready[3])}, 다시 1개로 ${at(k.backAt)}` : ''} | 밀린 PDF 를 다 끝낼 때까지 ${k.podSeconds.toFixed(0)}파드·초`);
  }
  if (row.fault) {
    const f = row.fault, span = (x) => (x.failed ? `${x.failed}건(${x.failFrom.toFixed(1)}~${x.failTo.toFixed(1)}초)` : '0건'), gap = (g) => (g.seconds ? `${g.seconds}초(${g.from}초부터)` : '없음');
    console.log(`     사고: ${f.steps.map((s) => `${s.at.toFixed(1)}초 ${s.label}${s.ok ? '' : ' [실패]'}${s.done - s.at > 3 ? `(${(s.done - s.at).toFixed(0)}초 걸림)` : ''}${s.ok ? '' : ` ${s.note}`}`).join(', ') || '기록 없음'}`);
    console.log(`     실패한 요청: 예약 ${span(r.booking)}, 조회 ${span(r.slots)}, PDF 접수 ${span(r.pdf)} | 한 건도 처리하지 못한 가장 긴 시간: 예약 ${gap(f.bookingGap)}${f.pdfGap ? `, PDF 접수 ${gap(f.acceptGap)}, PDF 완성 ${gap(f.pdfGap)}` : ''}`);
    const o = f.outage, b = f.bookings, when = (x) => (x.lost ? `(${x.lostFrom.toFixed(1)}~${x.lostTo.toFixed(1)}초에 답한 것${x.reused ? `, 그중 번호가 남에게 다시 나간 것 ${x.reused}건` : ''})` : '');
    console.log(`     예약 확정이 끊긴 시간 ${o.seconds.toFixed(1)}초${o.seconds > 0.5 ? `(${o.from.toFixed(1)}초부터${o.to === undefined ? ' 끝까지' : ''})` : ''} | 확정이라고 답한 예약 ${b.answered}건 중 DB 에 없는 것 ${b.lost}건${when(b)}${f.pdfs ? `, 접수한 PDF ${f.pdfs.answered}건 중 ${f.pdfs.lost}건${when(f.pdfs)} | 다시 만든 PDF ${f.redonePdf ?? '?'}건` : ''}`
      + ` | 저장됐지만 답을 못 받은 예약 ${b.unanswered}건${f.pdfs ? `, PDF 접수 ${f.pdfs.unanswered}건` : ''}${f.copies ? ` | 두 DB 의 예약 ${f.copies[0] === f.copies[1] ? '같음' : `다름 ${f.copies.join(' ')}`}` : ''}`);
  }
  if (two) console.log(`     DB: 주인 ${row.primary.join(' → ')}, CPU ${DB_BOXES.map((b) => `${b} ${dbEach[b].toFixed(2)}`).join(', ')}코어, 메모리 ${DB_BOXES.map((b) => `${b} ${dbMB[b]}`).join(', ')}MB`);
  const cores = (x) => (x === undefined ? '?' : Math.max(0, x).toFixed(1));
  console.log(`     시험 밖: 윈도우 쪽 다른 프로그램 ${cores(outside.windows)}코어(쉴 때 ${cores(quiet.windows)}), 다른 컨테이너 ${cores(outside.others)}, Ubuntu 배포판 ${cores(outside.ubuntu)}, 가상 머신 나머지 ${cores(outside.vmRest)}코어, 여유 메모리 최저 ${freeMin.toFixed(1)}GB${freeMinAll < freeMin ? `(이어진 뒤 ${freeMinAll.toFixed(1)})` : ''}, CPU 속도 ${speed ?? '?'}%`
    + (disturbed.length ? ` | 방해: ${disturbed.join('; ')}` : ''));
  if (jobs) {
    const planned = r.rate.pdf * seconds, share = (n) => `${((n / planned) * 100).toFixed(1)}%`;
    console.log(`     PDF 작업: 접수 ${jobs.accepted}, 완료 ${jobs.done}, 실패 ${jobs.failed}, 남음 ${jobs.left} | 예정한 PDF 중 1초 안에 완료 ${share(jobs.in1s)}, 60초 안에 ${share(jobs.in60s)}`
      + ` | 완료까지 중앙값 ${jobs.p50.toFixed(2)}초, 95% ${jobs.p95.toFixed(2)}초, 최대 ${jobs.max.toFixed(1)}초 | 부하가 끝나고 ${jobs.drainSeconds.toFixed(0)}초 뒤에 대기열이 비었다 | 1초 뒤 받으러 갔을 때 준비됨 ${((r.ready.rate ?? 0) * 100).toFixed(1)}%`);
  }
  if (!recovered) break;
}

if (!results.length) process.exit(1);
const down = results.filter((r) => !r.recovered).length;
if (down) console.log('무너짐: 부하가 끝나고 60초가 지나도 남은 요청을 처리하지 못했다. 로그는 docker compose logs app');
const spread = (name, pick) => {
  const v = results.map(pick).filter((x) => x !== undefined).sort((x, y) => x - y);
  if (!v.length) return { name };
  const mid = v[v.length >> 1];
  const s = ((v.at(-1) - v[0]) / mid) * 100;
  console.log(`  ${name}: 중앙값 ${mid.toFixed(2)}, 편차 ${s.toFixed(0)}%`);
  return { name, median: mid, spreadPct: s };
};
console.log('편차 (가장 큰 값과 작은 값의 차이 ÷ 중앙값)');
const summary = [
  spread('예약 95% ms', (r) => r.booking.p95), spread('조회 95% ms', (r) => r.slots.p95), spread(queue ? 'PDF 접수 95% ms' : 'PDF 95% ms', (r) => r.pdf.p95),
  spread(queue ? 'PDF 접수 중앙값 ms' : 'PDF 중앙값 ms', (r) => r.pdf.p50), spread('앱 CPU 코어', (r) => r.appCores),
  ...(queue ? [spread('PDF 완료까지 중앙값 초', (r) => r.pdfJobs?.p50), spread('PDF 완료까지 95% 초', (r) => r.pdfJobs?.p95)] : [])];
// 부하 도구가 못 따라간 회차: 살아 있는 앱인데 요청의 0.1% 넘게 제때 보내지 못했거나, k6 가 제 한도(1코어)에 닿았다. 사고 시험은 끊긴 동안 요청이 밀리는 것이 당연하므로 뒤의 것만 본다
const invalid = results.map((r, i) => ((r.recovered && !r.event && r.dropped > r.total * 0.001) || r.k6Cores > 0.9 ? i + 1 : 0)).filter(Boolean);
if (invalid.length) console.log(`주의: ${invalid.join(', ')}번째 회차는 부하 도구가 한계였다. 이 결과는 쓰지 않는다`);
const noisy = results.map((r, i) => (r.disturbed.length ? i + 1 : 0)).filter(Boolean);
if (noisy.length) console.log(`주의: ${noisy.join(', ')}번째 회차는 시험 밖의 다른 작업에 방해받았다. 이 결과는 쓰지 않는다`);

const file = `results/${name}.json`;
writeFileSync(file, JSON.stringify({ version, level, pdfRate, seconds, warmCosts, results, summary }, null, 1));
console.log(`저장: ${file}`);
if (down) process.exit(2);
