// 부하 시나리오. 서버가 느려져도 정해진 속도로 계속 보낸다 — 실제 사용자는 서버 사정을 봐주지 않는다.
import { sleep } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { Counter, Rate, Trend } from 'k6/metrics';

const LEVELS = {            // 초당 건수. 근거는 PLAN.md 4절
  normal: { booking: 50, slots: 150, pdf: 5 },
  busy: { booking: 100, slots: 300, pdf: 20 },
  storm: { booking: 200, slots: 600, pdf: 75 },
};
const warm = __ENV.LEVEL === 'warm';
const QUEUE = __ENV.PDF_FLOW === 'queue';      // v2: PDF 를 접수하고 나중에 받는다
const rate = { ...LEVELS[__ENV.LEVEL || 'normal'] };
if (__ENV.PDF_RATE && !warm) rate.pdf = Number(__ENV.PDF_RATE);
const duration = `${__ENV.DURATION_SEC || 60}s`;
const BASE = __ENV.BASE_URL || 'http://app:8080';

// 사용자가 기다려 줄 시간. 넘으면 실패로 센다
const TIMEOUT = { booking: '10s', slots: '10s', pdf: '60s' };
const scenario = (kind, vus, maxVUs) => ({
  executor: 'constant-arrival-rate', exec: kind, rate: rate[kind], timeUnit: '1s', duration,
  preAllocatedVUs: vus, maxVUs, gracefulStop: '60s', tags: { kind },
});

// 예열: 답을 받아야 다음을 보내므로 밀리지 않는다
const closed = (kind, vus) => ({ executor: 'constant-vus', exec: kind, vus, duration });

const withoutZero = (all) => Object.fromEntries(Object.entries(all).filter(([kind]) => rate[kind] > 0));

export const options = {
  discardResponseBodies: true,
  // 예열에는 예약과 조회도 넣는다. 서비스가 따로 떠 있으면 PDF 만으로는 예약 쪽이 데워지지 않는다
  scenarios: warm ? { pdf: closed('pdf', 4), booking: closed('booking', 2), slots: closed('slots', 2) } : withoutZero({
    booking: scenario('booking', 150, 400),
    slots: scenario('slots', 250, 600),
    pdf: scenario('pdf', 100, 900),
  }),
  summaryTrendStats: ['count', 'min', 'med', 'p(95)', 'p(99)', 'max'],
};

const failed = new Counter('failed_requests');
const served = { booking: new Counter('ok_booking'), slots: new Counter('ok_slots'), pdf: new Counter('ok_pdf') };
const full = new Counter('booking_conflicts');       // 이미 예약했거나 정원이 찬 자리. 오류가 아니다
const time = { booking: new Trend('time_booking', true), slots: new Trend('time_slots', true), pdf: new Trend('time_pdf', true) };
// 실패한 요청을 보낸 때(시작한 뒤 초). 사고를 내는 시험에서 언제부터 언제까지 실패했는지 본다
const failAt = { booking: new Trend('fail_at_booking'), slots: new Trend('fail_at_slots'), pdf: new Trend('fail_at_pdf') };
const ready = new Rate('pdf_ready_1s');        // v2: 접수하고 1초 뒤에 받으러 갔을 때 준비돼 있던 비율
http.setResponseCallback(http.expectedStatuses(200, 201, 202, 409));

// 사고를 내는 시험(TRACE=1): 확정이라고 답받은 것을 한 줄씩 남긴다. 끝난 뒤 DB 에 정말 있는지 한 건씩 맞춰 본다
const trace = (...parts) => { if (__ENV.TRACE && !warm) console.log(parts.join(' ')); };

const rand = (n) => 1 + Math.floor(Math.random() * n);
const pad = (n) => String(n).padStart(2, '0');

function done(kind, res, ok) {
  time[kind].add(res.timings.duration);
  const good = ok.includes(res.status);
  failed.add(good ? 0 : 1);
  served[kind].add(good ? 1 : 0);
  if (!good) failAt[kind].add((Date.now() - res.timings.duration - exec.scenario.startTime) / 1000);
}
export function booking() {
  const slotId = rand(19200), patientId = rand(100000), body = JSON.stringify({ slotId, patientId });
  const res = http.post(`${BASE}/bookings`, body, { headers: { 'Content-Type': 'application/json' }, timeout: TIMEOUT.booking, responseType: 'text', tags: { name: 'booking' } });
  if (res.status === 201) trace('B', Date.now(), res.json('id'), patientId, slotId);
  full.add(res.status === 409 ? 1 : 0);
  done('booking', res, [201, 409]);
}
export function slots() {
  done('slots', http.get(`${BASE}/hospitals/${rand(20)}/slots?date=2027-01-${pad(3 + rand(28))}`, { timeout: TIMEOUT.slots, tags: { name: 'slots' } }), [200]);
}
export function pdf() {
  if (!QUEUE) return done('pdf', http.get(`${BASE}/results/${rand(5000)}/pdf`, { timeout: TIMEOUT.pdf, tags: { name: 'pdf' } }), [200]);
  // v2: 접수는 바로 끝난다. 사용자는 1초 뒤에 한 번 받으러 온다(아직이면 409)
  const checkup = rand(5000), res = http.post(`${BASE}/results/${checkup}/pdf-jobs`, null, { timeout: TIMEOUT.booking, responseType: 'text', tags: { name: 'pdf-submit' } });
  done('pdf', res, [202]);
  if (res.status !== 202) return;
  trace('P', Date.now(), res.json('id'), checkup);
  const file = `${BASE}/pdf-jobs/${res.json('id')}/file`, got = () => http.get(file, { timeout: TIMEOUT.booking, tags: { name: 'pdf-file' } }).status === 200;
  if (warm) {      // 예열: 다 만들어질 때까지 기다렸다가 받고 다음을 보낸다
    for (let i = 0; i < 1000 && !got(); i++) sleep(0.02);
    return;
  }
  sleep(1);
  ready.add(got());
}

export function handleSummary(data) {
  const v = (name) => data.metrics[name]?.values ?? {};
  // startedAt: 부하를 시작한 시각(밀리초). DB 와 같은 가상 머신의 시계라서 DB 에 적힌 시각과 바로 견줄 수 있다
  const out = { rate, ready: v('pdf_ready_1s'), runMs: data.state.testRunDurationMs, startedAt: Date.now() - data.state.testRunDurationMs, dropped: v('dropped_iterations').count ?? 0, failed: v('failed_requests').count ?? 0, conflicts: v('booking_conflicts').count ?? 0, total: v('http_reqs').count ?? 0 };
  for (const kind of Object.keys(time)) {
    const t = v(`time_${kind}`);
    const f = v(`fail_at_${kind}`);
    out[kind] = { p50: t.med, p95: t['p(95)'], p99: t['p(99)'], max: t.max, count: t.count, ok: v(`ok_${kind}`).count ?? 0,
      failed: f.count ?? 0, failFrom: f.min, failTo: f.max };
  }
  return { stdout: `\nRESULT ${JSON.stringify(out)}\n` };
}
