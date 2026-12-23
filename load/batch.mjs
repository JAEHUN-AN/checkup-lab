// 자리를 비운 동안 측정 묶음을 끝까지 돌린다. 한가해지기를 기다렸다 시작하고, 방해받은 시험은 다시 재고, 끝나면 모두 멈춘다.
// 사용: node load/batch.mjs <묶음>           (키보드·마우스 입력이 10분 멈추고 노트북이 한가해지면 시작한다)
//       node load/batch.mjs <묶음> --now     (입력이 멈추기를 기다리지 않는다. CPU 와 메모리는 그대로 본다)
//       node load/batch.mjs                  (묶음 목록. 묶음은 load/batches.mjs 에 적는다)
// 옵션: --idle-min 10   입력이 멈춰 있어야 하는 분
//       --wait-hours 10 이 시간 안에 끝내지 못하면 남은 시험을 그만둔다
//       --retries 2     방해받은 시험을 다시 재는 횟수
//       --keep          끝나도 클러스터와 컨테이너를 멈추지 않는다
//       --only 'DB one' 제목에 이 글자가 든 시험만 돌린다
//       --as v2x2 --db async   이미 떠 있는 모양. 적으면 환경을 처음부터 다시 띄우지 않는다
//       --max-cpu 2     시작 조건으로 보는 노트북 CPU(코어). 노트북을 쓰면서 도구만 점검할 때 올린다
// 결과: results/batch-<시각>.md (보고서), results/batch-<시각>.log (진행 기록)
// 도는 동안 노트북이 절전에 들어가지 않게 붙잡아 둔다(화면은 꺼져도 된다). 덮개를 닫으면 멈춘다.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import batches from './batches.mjs';
import { between, inputIdleSeconds, OURS, snapshot } from './host.mjs';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));      // 어디서 실행하든 프로젝트 폴더에서 돈다
const [name, ...rest] = process.argv.slice(2);
const only = rest.includes('--only') ? rest[rest.indexOf('--only') + 1] : '';
const batch = batches[name] && { ...batches[name], jobs: batches[name].jobs.filter((j) => j.title.includes(only)) };
if (!batch) {
  console.log('묶음을 골라 주세요: node load/batch.mjs <이름> [--now]');
  for (const [key, b] of Object.entries(batches)) console.log(`  ${key}: ${b.title} (약 ${b.jobs.reduce((s, j) => s + (j.minutes ?? 15), 0)}분, 시험 ${b.jobs.length}개)`);
  process.exit(name ? 1 : 0);
}
if (!batch.jobs.length) { console.log(`제목에 "${only}" 가 든 시험이 없다: ${batches[name].jobs.map((j) => j.title).join(', ')}`); process.exit(1); }
const flag = (f) => rest.includes(`--${f}`);
const opt = (f, def) => (flag(f) ? Number(rest[rest.indexOf(`--${f}`) + 1]) : def);
const now = flag('now'), idleMin = opt('idle-min', 10), retries = opt('retries', 2);
const startedAt = Date.now(), deadline = startedAt + opt('wait-hours', 10) * 3600e3;

// 이 조건을 두 번 잇달아 채워야 시험을 시작한다
const GATE = { hostCores: opt('max-cpu', 2.0), others: 0.3, ubuntu: 0.3, freeBeforeStart: 5.0, freeBeforeRun: 2.5 };

mkdirSync('results/evidence/disturbed', { recursive: true });
const stamp = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
const logFile = `results/batch-${stamp}.log`, reportFile = `results/batch-${stamp}.md`;
const clock = (t = Date.now()) => new Date(t).toLocaleTimeString('ko-KR', { hour12: false });
const log = (line) => { const s = `${clock()} ${line}`; console.log(s); appendFileSync(logFile, s + '\n'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ago = (sec) => (sec >= 90 ? `${Math.round(sec / 60)}분` : `${Math.round(sec)}초`);

let child;      // 지금 돌고 있는 명령. 중간에 끊을 때 함께 끝낸다
const killTree = (pid) => { try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 이미 끝났다 */ } };
/** 명령을 돌리고 나온 글을 모은다. show 면 한 줄씩 진행 기록에도 남긴다 */
function exec(cmd, args, { env, minutes = 10, show = false } = {}) {
  return new Promise((resolve) => {
    let out = '', pending = '', timedOut = false;
    child = spawn(cmd, args, { env: { ...process.env, ...env }, windowsHide: true });
    const pid = child.pid;
    const take = (data) => {
      const text = data.toString();
      out += text;
      if (!show) return;
      const lines = (pending + text).split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) if (line.trim()) log(`  | ${line.slice(0, 600)}`);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const timer = setTimeout(() => { timedOut = true; log(`제한 시간 ${minutes}분을 넘겨 끊는다: ${cmd} ${args.join(' ')}`); killTree(pid); }, minutes * 60_000);
    const done = (code) => { clearTimeout(timer); if (show && pending.trim()) log(`  | ${pending.slice(0, 600)}`); child = undefined; resolve({ code: timedOut ? -2 : code, out }); };
    child.on('close', done);
    child.on('error', (e) => { out += String(e); done(-1); });
  });
}
const reclaim = async () => {      // 가상 머신이 쥐고 있는 빈 메모리를 윈도우로 돌려준다. sync 는 부르지 않는다(다른 파일 시스템을 기다리다 멈춘 적이 있다)
  await exec('wsl.exe', ['-d', 'docker-desktop', 'sh', '-c', 'echo 1 > /proc/sys/vm/drop_caches; echo 1 > /proc/sys/vm/compact_memory'], { minutes: 1 });
  await sleep(8000);
};

/** 지금 한가한지 한 번 본다 (약 10초) */
async function look(needIdleSec, needFreeGB) {
  const a = snapshot();
  await sleep(6000);
  const o = between(a, snapshot()), idle = needIdleSec > 0 ? inputIdleSeconds() : undefined, why = [];
  if (idle !== undefined && idle < needIdleSec) why.push(`${ago(idle)} 전에 키보드나 마우스를 썼다`);
  if (o.host > GATE.hostCores) why.push(`노트북 CPU ${o.host.toFixed(1)}코어`);
  if (o.freeGB < needFreeGB) why.push(`여유 메모리 ${o.freeGB.toFixed(1)}GB`);
  if ((o.others ?? 0) > GATE.others) why.push(`다른 컨테이너 ${o.others.toFixed(1)}코어 (${o.otherNames.join(', ')})`);
  if ((o.ubuntu ?? 0) > GATE.ubuntu) why.push(`Ubuntu 배포판 ${o.ubuntu.toFixed(1)}코어`);
  return { ok: why.length === 0, why, o };
}
const waits = [];      // 보고서에 적을, 기다린 까닭
async function waitQuiet(label, needIdleSec, needFreeGB) {
  let passes = 0, lastLog = 0, waited = false;
  const from = Date.now();
  while (Date.now() < deadline) {
    const q = await look(needIdleSec, needFreeGB);
    passes = q.ok ? passes + 1 : 0;
    if (passes >= 2) {
      if (waited) { log(`한가해졌다 (${ago((Date.now() - from) / 1000)} 기다림): ${label}`); waits.push(`${label}: ${ago((Date.now() - from) / 1000)} 기다렸다`); }
      return true;
    }
    if (!q.ok) {
      if (!waited || Date.now() - lastLog > 10 * 60_000) { log(`기다린다 (${label}): ${q.why.join(', ')}`); lastLog = Date.now(); }
      waited = true;
      if (q.o.freeGB < needFreeGB) await reclaim();      // 가상 머신이 쥐고 있는 메모리는 기다린다고 돌아오지 않는다
      await sleep(30_000);
    }
  }
  return false;
}

const word = (f) => (flag(f) ? rest[rest.indexOf(`--${f}`) + 1] : undefined);
let envNow = word('as') && 'v3';      // 지금 떠 있는 환경: 'v3'(k3d 클러스터) 또는 'compose'(모놀리스용 DB 만)
let warm;        // 바로 앞 시험이 깨끗하게 끝났으면 그 앱과 DB 의 모양. 같은 모양이 이어지면 앱을 다시 띄우고 데우지 않는다
let dbNow = word('db') ?? 'one';      // DB 모양(하나, 둘). 묶음을 시작할 때와 환경을 새로 켤 때는 늘 하나다
const SHAPES = { v3: 'v3', v2x2: 'monolith-2', 'v4-one': 'small-1', 'v4-fixed': 'small-3', 'v4-auto': 'auto' };
let shapeNow = SHAPES[word('as')];    // 클러스터에 떠 있는 앱의 모양
const SAME_APP = ['async', 'sync', 'sync-nofailsafe'];      // 앱의 DB 연결 설정이 같다. 이 사이에서 바뀔 때는 앱이 다시 뜨지 않는다
async function ensure(version) {
  const want = SHAPES[version] ? 'v3' : 'compose';
  if (want === envNow) return want === 'v3' ? reshape(version) : true;
  log(want === 'v3' ? '클러스터를 켠다' : '클러스터를 멈추고 DB 만 켠다');
  let r;
  if (want === 'v3') {
    await exec('docker', ['compose', 'stop', 'app'], { minutes: 2 });      // 모놀리스가 떠 있으면 CPU 와 메모리를 나눠 쓴다
    r = await exec(process.execPath, ['deploy/v3.mjs', 'up'], { minutes: 15 });
  }
  else {
    await exec('k3d', ['cluster', 'stop', 'checkup'], { minutes: 3 });      // 클러스터가 없으면 실패하지만 상관없다
    r = await exec('docker', ['compose', 'up', '-d', '--wait', 'db'], { minutes: 5 });
  }
  if (r.code !== 0) { log(`환경을 준비하지 못했다:\n${r.out.slice(-1500)}`); return false; }
  envNow = want;
  if (dbNow !== 'one') await exec('docker', ['compose', '--profile', 'ha', 'stop', 'pg1', 'pg2', 'etcd'], { minutes: 2 });
  dbNow = 'one';
  shapeNow = want === 'v3' ? 'v3' : undefined;      // up 은 늘 v3 모양으로 되돌린다
  await reclaim();
  return want === 'v3' ? reshape(version) : true;
}
async function ensureDb(shape) {
  if (shape === dbNow) return true;
  log(`DB 를 ${shape} 모양으로 바꾼다`);
  const r = await exec(process.execPath, ['deploy/v3.mjs', 'db', shape], { minutes: 10 });
  if (r.code !== 0) { log(`DB 모양을 바꾸지 못했다:\n${r.out.slice(-1500)}`); return false; }
  warm = warm && SAME_APP.includes(shape) && SAME_APP.includes(dbNow) ? warm.replace(/[^/]*$/, shape) : undefined;
  dbNow = shape;
  return true;
}
async function reshape(version) {
  const mode = SHAPES[version];
  if (mode === shapeNow) return true;
  log(`앱을 ${mode} 모양으로 바꾼다`);
  const r = await exec(process.execPath, ['deploy/v3.mjs', 'workers', mode], { minutes: 10 });
  if (r.code !== 0) { log(`모양을 바꾸지 못했다:\n${r.out.slice(-1500)}`); return false; }
  shapeNow = mode;
  return true;
}
/** 방해받은 시도의 결과 파일을 따로 옮긴다 */
function setAside(file) {
  const base = file.replace(/^results\//, '').replace(/\.json$/, '');
  for (const f of readdirSync('results')) if (f === `${base}.json` || f.startsWith(`${base}-`)) renameSync(`results/${f}`, `results/evidence/disturbed/${f}`);
}
const plannedRuns = (job) => (job.args.includes('--runs') ? Number(job.args[job.args.indexOf('--runs') + 1]) : 3);

// 절전 방지. 이 스크립트가 끝나면 스스로 끝난다
const AWAKE = `Add-Type -Namespace Lab -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'
[void][Lab.Power]::SetThreadExecutionState([uint32]2147483649)
while (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) { Start-Sleep 20 }`;
const awake = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', AWAKE], { stdio: 'ignore', windowsHide: true });

const records = [];
let measureFrom, stopping = false;
async function finish(code) {
  if (!flag('keep')) {
    log('끝: 클러스터와 컨테이너를 멈춘다');
    await exec('k3d', ['cluster', 'stop', 'checkup'], { minutes: 3 });
    await exec('docker', ['compose', '--profile', 'v3', '--profile', 'ha', 'stop'], { minutes: 3 });
    await reclaim();
  }
  awake.kill();
  const lines = [`# 측정 묶음: ${batch.title}`, '',
    `- 걸어 둔 시각 ${clock(startedAt)}, 측정을 시작한 시각 ${measureFrom ? clock(measureFrom) : '시작하지 못함'}, 끝난 시각 ${clock()}`,
    ...waits.map((w) => `- ${w}`), '',
    '| 시험 | 결과 | 시도 | 결과 파일 |', '|---|---|---|---|',
    ...records.map((r) => `| ${r.job.title} | ${r.status} | ${r.attempts.length} | ${r.file ?? ''} |`), ''];
  for (const r of records) {
    lines.push(`## ${r.job.title}`, '');
    for (const a of r.attempts) {
      lines.push(`${a.attempt}번째 시도: ${a.bad.length ? `쓰지 않음 (${a.bad.join(' / ')})` : '깨끗함'}`, '', '```', ...a.lines, '```', '');
      if (a.tail) lines.push('마지막 출력:', '', '```', a.tail, '```', '');
    }
  }
  writeFileSync(reportFile, lines.join('\n'));
  log(`보고서: ${reportFile}`);
  process.exit(code);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { if (stopping) return; stopping = true; log('중간에 끊겼다'); if (child) killTree(child.pid); });

log(`묶음 "${name}": ${batch.title}. 시험 ${batch.jobs.length}개, 약 ${batch.jobs.reduce((s, j) => s + (j.minutes ?? 15), 0)}분`);
// 이미 우리 컨테이너가 떠 있으면 그만큼 메모리를 쓰고 있는 것이므로, 띄울 자리까지 요구하지 않는다
const alreadyUp = (() => { try { return execFileSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' }).split('\n').some((n) => OURS.test(n.trim())); } catch { return false; } })();
if (!(await waitQuiet('시작', now ? 0 : idleMin * 60, alreadyUp ? GATE.freeBeforeRun : GATE.freeBeforeStart))) {
  for (const job of batch.jobs) records.push({ job, attempts: [], status: '노트북이 한가해지지 않아 하지 못함' });
  await finish(1);
}
measureFrom = Date.now();

for (const job of batch.jobs) {
  const rec = { job, attempts: [], status: '하지 못함' };
  records.push(rec);
  for (let attempt = 1; attempt <= 1 + retries && !stopping; attempt++) {
    if (Date.now() > deadline) { rec.status = '시간이 모자라 하지 못함'; break; }
    if (!(await ensure(job.env?.VERSION ?? 'v1')) || !(await ensureDb(job.env?.DB_SHAPE ?? 'one'))) { rec.status = '환경을 준비하지 못함'; break; }
    if (!(await waitQuiet(job.title, now ? 0 : 120, GATE.freeBeforeRun))) { rec.status = '노트북이 한가해지지 않아 하지 못함'; break; }
    log(`시작: ${job.title}${attempt > 1 ? ` (${attempt}번째 시도)` : ''}`);
    const shape = `${job.env?.VERSION}/${dbNow}`, reuse = job.reuse && warm === shape;
    warm = undefined;
    const r = await exec(process.execPath, ['load/run.mjs', ...job.args], { env: { ...job.env, ...(reuse ? { REUSE_APP: '1' } : {}) }, minutes: (job.minutes ?? 15) * 2, show: true });
    const file = r.out.match(/저장: (results\/\S+\.json)/)?.[1];
    const a = { attempt, bad: [], lines: r.out.split(/\r?\n/).filter((l) => /^(\d+회:|     \S|예열:|무너짐|주의|중단)/.test(l)) };
    rec.attempts.push(a);
    if (!file || !existsSync(file)) { a.bad.push('측정 도구가 결과를 내지 못했다'); a.tail = r.out.slice(-800); }
    else {
      const rows = JSON.parse(readFileSync(file, 'utf8')).results;
      if (rows.every((row) => row.recovered)) warm = shape;
      rows.forEach((row, i) => {
        for (const d of row.disturbed ?? []) a.bad.push(`${i + 1}회: ${d}`);
        // 사고를 내는 시험에서는 답을 못 받은 요청이 쌓여 제때 보내지 못하는 것도 결과의 일부다
        if ((row.recovered && !row.event && row.dropped > row.total * 0.001) || row.k6Cores > 0.9) a.bad.push(`${i + 1}회: 부하 도구가 한계였다`);
      });
      if (rows.length < plannedRuns(job) && rows.every((row) => row.recovered)) a.bad.push(`${plannedRuns(job)}번 중 ${rows.length}번만 돌았다`);
    }
    if (!a.bad.length) { rec.status = '완료'; rec.file = file; break; }
    log(`쓰지 않는다: ${a.bad.join(' / ')}`);
    if (file && existsSync(file)) setAside(file);
    rec.status = '방해받아 쓸 수 없음';
    await reclaim();
  }
  if (stopping) break;
}
await finish(records.every((r) => r.status === '완료') && !stopping ? 0 : 1);
