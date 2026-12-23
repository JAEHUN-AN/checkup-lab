// 모놀리스 2개의 DB 연결 풀을 2초마다 적는다. 죽은 연결을 앱이 붙잡고 있는지 볼 때 쓴다(PLAN 16절).
// 앱 지표는 파드 안에만 열려 있어 쿠버네티스 API 를 거쳐 읽는다. 지표를 만드는 데 앱 CPU 가 들므로 비용을 재는 시험에는 켜지 않는다.
// 사용: node load/pools.mjs <기록 파일> <몇 초 동안>
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const [file, seconds] = process.argv.slice(2), PORT = 18099, api = `http://127.0.0.1:${PORT}/api/v1/namespaces/checkup/pods`;
if (!file || !(Number(seconds) > 0)) throw new Error('사용: node load/pools.mjs <기록 파일> <몇 초 동안>');
const proxy = spawn('kubectl', ['--context', 'k3d-checkup', 'proxy', `--port=${PORT}`], { stdio: 'ignore' });
process.on('exit', () => proxy.kill());
const get = async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(3000) }); if (!r.ok) throw new Error(`${r.status}`); return r.text(); };
const pods = async () => JSON.parse(await get(`${api}?labelSelector=${encodeURIComponent('app.kubernetes.io/name=monolith')}`)).items
  .filter((p) => p.status.phase === 'Running' && !p.metadata.deletionTimestamp).map((p) => p.metadata.name);
/** 풀마다 { total, active, idle, pending } */
async function pools(pod) {
  const out = {};
  for (const [, kind = '_total', labels, value] of (await get(`${api}/${pod}:8081/proxy/actuator/prometheus`)).matchAll(/^hikaricp_connections(_active|_idle|_pending)?\{([^}]*)\} (\S+)/gm)) {
    (out[labels.match(/pool="([^"]*)"/)[1]] ??= {})[kind.slice(1)] = Number(value);
  }
  return out;
}
const until = Date.now() + Number(seconds) * 1000;
await new Promise((r) => setTimeout(r, 1500));
while (Date.now() < until) {
  const at = Date.now(), row = { at };
  try { await Promise.all((await pods()).map(async (p) => { row[p.split('-').at(-1)] = await pools(p).catch((e) => `답 없음 (${e.message})`); })); } catch (e) { row.error = e.message; }
  appendFileSync(file, JSON.stringify(row) + '\n');
  await new Promise((r) => setTimeout(r, Math.max(0, at + 2000 - Date.now())));
}
process.exit(0);
