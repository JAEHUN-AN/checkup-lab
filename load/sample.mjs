// 1초마다 앱 안의 자원 사용량과 사용자 한 명이 느끼는 응답 시간을 적는다. run.mjs 가 띄우고 끝낸다.
// 앱이 지표에 답하지 못한 초는 metrics: false 로 남긴다. 그것도 무너졌다는 신호다.
// 셋째 인자로 초를 주면(예: 3,6,10) 그때 요청 스레드가 각각 무엇을 하고 있었는지도 적는다.
import { appendFileSync, writeFileSync } from 'node:fs';
import { freemem } from 'node:os';

const [file, dumpAt = ''] = process.argv.slice(2), start = Date.now();
const dumps = dumpAt.split(',').filter(Boolean).map(Number);
const MANAGE = process.env.METRICS_URL ?? 'http://127.0.0.1:8101/actuator';      // 빈 값이면 앱 지표를 읽지 않는다(v3)
const PROBE = process.env.PROBE_URL ?? 'http://127.0.0.1:8100/hospitals/1/slots?date=2027-01-05';
const RABBIT = process.env.RABBIT_URL;      // v3: 메시지 큐에 쌓인 양을 읽는다
let last, busy = false, rawSaved = false;
const write = (row) => appendFileSync(file, JSON.stringify({ at: +((Date.now() - start) / 1000).toFixed(1), ...row }) + '\n');

async function metrics() {
  const text = await (await fetch(`${MANAGE}/prometheus`, { signal: AbortSignal.timeout(2500) })).text();
  const sum = (name, label = '') => [...text.matchAll(new RegExp(`^${name}(?:\\{([^}]*)\\})? (\\S+)$`, 'gm'))]
    .filter((m) => (m[1] ?? '').includes(label)).reduce((a, m) => a + Number(m[2]), 0);
  // 시각은 앱이 잰 값을 쓴다. 응답이 늦게 와도 CPU 를 쓴 시간과 흐른 시간이 어긋나지 않는다
  const now = { t: sum('process_uptime_seconds'), cpu: sum('process_cpu_time_ns_total') / 1e9, gc: sum('jvm_gc_pause_seconds_sum') };
  const sec = last && now.t - last.t;
  const row = {
    threads: sum('tomcat_threads_busy_threads', '8080"'),
    dbActive: sum('hikaricp_connections_active', 'pool="web"') + sum('hikaricp_connections_active', 'pool="HikariPool-1"'),
    dbWaiting: sum('hikaricp_connections_pending', 'pool="web"') + sum('hikaricp_connections_pending', 'pool="HikariPool-1"'),
    heapMB: Math.round(sum('jvm_memory_used_bytes', 'area="heap"') / 2 ** 20),
    liveMB: Math.round(sum('jvm_gc_live_data_size_bytes') / 2 ** 20),          // 큰 정리 뒤에도 남은 양. 정말로 쓰고 있는 메모리
    fullGc: sum('jvm_gc_pause_seconds_count', 'end of major GC'),
    errors: sum('logback_events_total', 'level="error"'),
    cpuTotal: now.cpu, gcTotal: now.gc,
    cores: sec > 0 ? +((now.cpu - last.cpu) / sec).toFixed(2) : undefined, gcPct: sec > 0 ? +(((now.gc - last.gc) / sec) * 100).toFixed(1) : undefined,
  };
  if (text.includes('checkup_pdf_jobs_waiting')) row.pdfWaiting = sum('checkup_pdf_jobs_waiting');
  if (sec > 0 || !last) last = now;
  return row;
}
/** v3: 대기열마다 쌓인 메시지 수(받아 갔지만 아직 처리 중인 것 포함) */
async function queues() {
  const res = await fetch(`${RABBIT}/api/queues?disable_stats=true&enable_queue_totals=true`, { headers: { authorization: `Basic ${process.env.RABBIT_AUTH}` }, signal: AbortSignal.timeout(2500) });
  const depth = Object.fromEntries((await res.json()).map((q) => [q.name, q.messages ?? 0]));
  return { pdfWaiting: depth['pdf.jobs'] ?? 0, notifyWaiting: depth['notify.booking'] ?? 0 };
}
async function probe() {
  const t = Date.now();
  try {
    const res = await fetch(PROBE, { signal: AbortSignal.timeout(10_000) });
    await res.arrayBuffer();
    return { slotsMs: Date.now() - t, slotsOk: res.ok, freeGB: +(freemem() / 2 ** 30).toFixed(2) };      // 노트북의 여유 메모리도 같이 적는다
  } catch { return { slotsMs: Date.now() - t, slotsOk: false, freeGB: +(freemem() / 2 ** 30).toFixed(2) }; }
}

// 요청 스레드 하나가 누구의 요청으로 무엇을 하고 있는지
const has = (t, cls, method) => t.stackTrace.some((f) => f.className.startsWith(cls) && (!method || f.methodName === method));
function classify(t) {
  const who = has(t, 'lab.checkup.result.ResultController') ? 'PDF' : has(t, 'lab.checkup.booking.BookingController', 'book') ? '예약'
    : has(t, 'lab.checkup.booking.BookingController', 'slots') ? '조회' : null;
  if (!who) return has(t, 'org.apache.tomcat.util.threads.TaskQueue') ? '쉬는 중' : '요청 읽기·응답 쓰기';
  const doing = has(t, 'com.zaxxer.hikari.pool.HikariPool', 'getConnection') ? 'DB 연결을 기다림' : has(t, 'org.postgresql') ? 'DB 와 주고받는 중'
    : has(t, 'lab.checkup.result.ResultPdfRenderer') ? '만드는 중' : '그 밖의 처리';
  return `${who}: ${doing}`;
}
async function dump() {
  const res = await fetch(`${MANAGE}/threaddump`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  const text = await res.text(), counts = {};
  for (const t of JSON.parse(text).threads) if (t.threadName.startsWith('http-nio-8080-exec')) { const k = classify(t); counts[k] = (counts[k] ?? 0) + 1; }
  if (!rawSaved && Date.now() - start > 9000) { rawSaved = true; writeFileSync(file.replace(/\.jsonl$/, '-threads.json'), text); }   // 분류를 다시 확인할 수 있게 한 번은 원본을 남긴다
  return { dump: counts };
}

/** v3·v4: 작업자 파드가 몇 개인지. kubectl 을 매초 띄우면 그 자체가 CPU 를 쓰므로 쿠버네티스 API 를 직접 부른다 */
let workers;
if (process.env.WATCH_WORKERS) {
  const { execFileSync } = await import('node:child_process'), { Agent, get } = await import('node:https');
  const c = JSON.parse(execFileSync('kubectl', ['--context', 'k3d-checkup', 'config', 'view', '--raw', '--minify', '-o', 'json'], { encoding: 'utf8' }));
  const { cluster } = c.clusters[0], { user } = c.users[0], pem = (x) => Buffer.from(x, 'base64');
  const agent = new Agent({ keepAlive: true, ca: pem(cluster['certificate-authority-data']), cert: pem(user['client-certificate-data']), key: pem(user['client-key-data']) });
  workers = () => new Promise((resolve, reject) => {
    const q = get(`${cluster.server}/apis/apps/v1/namespaces/checkup/deployments/pdf-worker`, { agent, timeout: 2500 }, (res) => {
      let t = '';
      res.on('data', (d) => { t += d; });
      res.on('end', () => { try { const d = JSON.parse(t); resolve({ replicas: d.spec.replicas, ready: d.status.readyReplicas ?? 0 }); } catch (e) { reject(e); } });
    });
    q.on('error', reject);
    q.on('timeout', () => q.destroy(new Error('늦음')));
  });
}

/** DB 를 둘로 띄운 시험: 둘이 각각 무엇인지. 답하지 않으면 죽었거나 연락이 끊긴 것이다 */
const PG = process.env.WATCH_PG ? { pg1: 'http://127.0.0.1:18081/patroni', pg2: 'http://127.0.0.1:18082/patroni' } : undefined;
async function databases() {
  const role = async (url) => {
    try {
      const s = await (await fetch(url, { signal: AbortSignal.timeout(900) })).json();
      return `${s.role}${s.sync_standby ? '(sync)' : ''}${s.state === 'running' ? '' : `:${s.state}`}@${s.timeline ?? '?'}`;
    } catch { return '답 없음'; }
  };
  const [pg1, pg2] = await Promise.all([role(PG.pg1), role(PG.pg2)]);
  return { pg1, pg2 };
}

let tick = 0;
setInterval(() => {
  tick++;
  const metricsOrQueues = MANAGE ? metrics : RABBIT ? queues : undefined;      // 모놀리스 2개(v2x2)는 둘 다 없다
  if (!metricsOrQueues) { /* 응답 시간만 적는다 */ }
  else if (!busy) { busy = true; metricsOrQueues().then((m) => write({ metrics: true, ...m }), () => write({ metrics: false })).finally(() => { busy = false; }); }
  else write({ metrics: false });
  probe().then(write);
  if (PG) databases().then(write);
  if (workers) workers().then(write, () => { /* 다음 초에 다시 읽는다 */ });
  if (MANAGE && dumps.includes(tick)) dump().then(write, () => write({ dump: null }));
}, 1000);
