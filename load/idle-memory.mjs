// 부하가 없을 때 앱의 모양마다 메모리를 얼마나 쓰는지 잰다. 띄우고, 데우고, 1분 쉬게 한 뒤 읽는다. 모양마다 약 3분
// 사용: node load/idle-memory.mjs [v3 auto monolith-2 v2]      결과: results/idle-memory-<시각>.json
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const shapes = process.argv.slice(2).length ? process.argv.slice(2) : ['v3', 'auto', 'monolith-2', 'v2'];
const run = (cmd, args, env) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env }, maxBuffer: 1 << 26 });
const sleep = (sec) => new Promise((r) => setTimeout(r, sec * 1000));
const GB = (text) => { const [, n, unit] = text.match(/([\d.]+)\s*([KMG])iB/); return Number(n) * { K: 1 / 1048576, M: 1 / 1024, G: 1 }[unit]; };
/** 무엇이 메모리를 쓰는지 묶어서 센다. DB 는 모든 모양이 똑같이 쓰므로 따로 둔다 */
const GROUPS = { app: /^(k3d-checkup-agent-0|checkup-lab-app-1)$/, platform: /^(k3d-checkup-server-0|k3d-checkup-serverlb)$/, queue: /^checkup-lab-rabbitmq-1$/, db: /^checkup-lab-db-1$/ };

const out = {};
let cluster = false;
for (const shape of shapes) {
  if (shape === 'v2') {
    try { run('k3d', ['cluster', 'stop', 'checkup']); } catch { /* 없으면 그만이다 */ }
    run('docker', ['compose', '--profile', 'v3', 'stop', 'rabbitmq']);
    run('docker', ['compose', 'up', '-d', '--wait', 'db']);
    run('docker', ['compose', 'up', '-d', '--no-deps', '--force-recreate', 'app'], { PDF_MODE: 'queue' });
  } else {
    if (!cluster) { run('docker', ['compose', 'stop', 'app']); run(process.execPath, ['deploy/v3.mjs', 'up']); cluster = true; }
    run(process.execPath, ['deploy/v3.mjs', 'workers', shape]);
  }
  const url = shape === 'v2' ? 'http://127.0.0.1:8100' : 'http://127.0.0.1:8200';
  for (let i = 0; i < 90; i++) { try { if ((await fetch(`${url}/hospitals/1/slots?date=2027-01-05`, { signal: AbortSignal.timeout(2000) })).ok) break; } catch { /* 뜨는 중 */ } await sleep(1); }
  run('docker', ['compose', 'run', '--rm', '-T', '-e', 'LEVEL=warm', '-e', 'DURATION_SEC=45', '-e', 'PDF_FLOW=queue', ...(shape === 'v2' ? [] : ['-e', 'BASE_URL=http://k3d-checkup-server-0']), 'k6', 'k6 run --quiet /load/scenario.js']);
  await sleep(60);
  const stats = run('docker', ['stats', '--no-stream', '--format', '{{.Name}}|{{.MemUsage}}']).trim().split('\n').map((l) => l.split('|'));
  const row = Object.fromEntries(Object.entries(GROUPS).map(([k, re]) => [k, +stats.filter(([n]) => re.test(n)).reduce((s, [, m]) => s + GB(m), 0).toFixed(2)]));
  row.withoutDb = +(row.app + row.platform + row.queue).toFixed(2);
  if (shape !== 'v2') row.pods = run('kubectl', ['--context', 'k3d-checkup', '-n', 'checkup', 'top', 'pods', '--no-headers']).trim().split('\n').map((l) => l.trim().split(/\s+/)).map(([n, , m]) => `${n.replace(/-[a-z0-9]+-[a-z0-9]+$/, '')} ${m}`);
  out[shape] = row;
  console.log(`${shape}: 앱 ${row.app}GB, 쿠버네티스 ${row.platform}GB, 메시지 큐 ${row.queue}GB = ${row.withoutDb}GB (따로 DB ${row.db}GB)${row.pods ? ` | ${row.pods.join(', ')}` : ''}`);
}
const file = `results/idle-memory-${new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}.json`;
writeFileSync(file, JSON.stringify(out, null, 1));
console.log(`저장: ${file}`);
