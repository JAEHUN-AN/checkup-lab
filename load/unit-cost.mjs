// 요청 한 건이 쓰는 CPU 를 잰다. 컨테이너가 실제로 쓴 CPU 시간(cgroup)을 처리 건수로 나눈다.
// 사용: node load/unit-cost.mjs   (약 1분)
import { execFileSync } from 'node:child_process';

const BASE = 'http://127.0.0.1:8100';
const ROUNDS = 3, SECONDS = 7;
const rand = (n) => 1 + Math.floor(Math.random() * n);

const work = {
  예약: { concurrency: 8, ok: 201, send: () => fetch(`${BASE}/bookings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slotId: rand(19200), patientId: rand(100000) }) }) },
  자리조회: { concurrency: 8, ok: 200, send: () => fetch(`${BASE}/hospitals/${rand(20)}/slots?date=2027-01-${String(3 + rand(28)).padStart(2, '0')}`) },
  결과지PDF: { concurrency: 3, ok: 200, send: () => fetch(`${BASE}/results/${rand(5000)}/pdf`) },
};

function cpu(service) {
  const text = execFileSync('docker', ['exec', `checkup-lab-${service}-1`, 'cat', '/sys/fs/cgroup/cpu.stat'], { encoding: 'utf8' });
  const v = (k) => Number(text.match(new RegExp(`^${k} (\\d+)`, 'm'))[1]);
  return { used: v('usage_usec') / 1000, throttled: v('nr_throttled') };
}
async function allocated() {
  const text = await (await fetch('http://127.0.0.1:8101/actuator/prometheus')).text();
  return Number(text.match(/^jvm_gc_memory_allocated_bytes_total\S* (\S+)/m)?.[1] ?? 0);
}
async function run(w, seconds) {
  const until = performance.now() + seconds * 1000, times = [];
  let ok = 0, bad = 0;
  await Promise.all(Array.from({ length: w.concurrency }, async () => {
    while (performance.now() < until) {
      const t = performance.now();
      const res = await w.send();
      await res.arrayBuffer();
      times.push(performance.now() - t);
      res.status === w.ok ? ok++ : bad++;
    }
  }));
  times.sort((a, b) => a - b);
  return { ok, bad, p50: times[times.length >> 1], p95: times[Math.floor(times.length * 0.95)] };
}
const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];

for (const w of Object.values(work)) await run(w, 6);                       // 자바가 최적화할 시간을 준다
const i0 = cpu('app').used; await new Promise((r) => setTimeout(r, 3000));
console.log(`쉬는 동안 앱 CPU: ${((cpu('app').used - i0) / 3000).toFixed(3)}코어`);

for (const [name, w] of Object.entries(work)) {
  const rows = [];
  for (let i = 0; i < ROUNDS; i++) {
    const a = cpu('app'), d = cpu('db'), m = await allocated();
    const r = await run(w, name === '자리조회' ? 3 : SECONDS);
    const a2 = cpu('app'), d2 = cpu('db'), m2 = await allocated();
    const n = r.ok + r.bad;
    rows.push({ app: (a2.used - a.used) / n, db: (d2.used - d.used) / n, mb: (m2 - m) / n / 1048576, n, bad: r.bad, p50: r.p50, p95: r.p95, thr: a2.throttled - a.throttled });
  }
  console.log(`${name}: 앱 CPU ${median(rows.map((r) => r.app)).toFixed(2)}ms (${rows.map((r) => r.app.toFixed(2)).join(' / ')}), DB CPU ${median(rows.map((r) => r.db)).toFixed(2)}ms, 메모리 할당 ${median(rows.map((r) => r.mb)).toFixed(1)}MB, 응답 중앙값 ${median(rows.map((r) => r.p50)).toFixed(0)}ms · 95% ${median(rows.map((r) => r.p95)).toFixed(0)}ms, 건수 ${rows.map((r) => r.n).join('/')}, 실패 ${rows.map((r) => r.bad).join('/')}, CPU 제한 걸림 ${rows.map((r) => r.thr).join('/')}`);
}
