// DB 를 둘(pg1, pg2)로 띄웠을 때 누가 주인인지 묻고 설정을 바꾼다. run.mjs, event.mjs, deploy/v3.mjs 가 같이 쓴다.
// 둘의 주인은 Patroni 가 정한다. 여기서는 Patroni 가 여는 상태 주소(8008)를 이 PC 에서 부른다.
import { execFileSync } from 'node:child_process';

export const MEMBERS = { pg1: 'http://127.0.0.1:18081', pg2: 'http://127.0.0.1:18082' };
export const box = (name) => `checkup-lab-${name}-1`;      // 컨테이너 이름
export const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Patroni 에게 묻거나 시킨다. 답하지 않으면 undefined */
export function call(name, path, { method = 'GET', body, seconds = 3 } = {}) {
  try {
    const text = execFileSync('curl', ['-s', '-m', String(seconds), '-X', method, ...(body ? ['-H', 'Content-Type: application/json', '-d', '@-'] : []), `${MEMBERS[name]}/${path}`],
      { encoding: 'utf8', input: body && JSON.stringify(body), stdio: [body ? 'pipe' : 'ignore', 'pipe', 'ignore'] });
    try { return JSON.parse(text); } catch { return text || undefined; }
  } catch { return undefined; }
}

/** 지금 쓰기를 받는 쪽의 이름 */
export function primary() {
  return Object.keys(MEMBERS).find((name) => { const s = call(name, 'patroni'); return s?.role === 'primary' && s.state === 'running'; });
}
export const other = (name) => Object.keys(MEMBERS).find((n) => n !== name);

/**
 * 둘 다 정상이고 대기 DB 가 따라잡았는지. sync 면 "받아 적어야 확정" 역할까지 맡았는지 본다.
 * 판정자에 적힌 상태(cluster)는 사고 직후 몇 초 동안 옛것이므로 둘에게 직접도 묻는다
 */
export function healthy(sync) {
  const now = Object.keys(MEMBERS).map((name) => call(name, 'patroni'));
  const main = now.find((s) => s?.role === 'primary' && s.state === 'running'), standby = now.find((s) => s?.role === 'replica' && s.state === 'running');
  if (!main || standby?.replication_state !== 'streaming' || standby.timeline !== main.timeline) return false;
  const noted = call('pg1', 'cluster')?.members?.find((m) => m.role !== 'leader');
  return noted?.state === 'streaming' && noted.lag <= 1 << 20 && (sync === undefined || (noted.role === 'sync_standby') === sync);
}
export function waitHealthy(sync, seconds = 180) {
  const from = Date.now();
  while (!healthy(sync)) {
    if (Date.now() - from > seconds * 1000) throw new Error(`DB 둘이 ${seconds}초 안에 정상이 되지 않았습니다: ${JSON.stringify(call('pg1', 'cluster') ?? call('pg2', 'cluster'))}`);
    pause(1000);
  }
  return (Date.now() - from) / 1000;
}
