// 자원마다 처음 한계에 닿은 시각(초)
import { globSync, readFileSync } from 'node:fs';
for (const file of process.argv.slice(2).flatMap((p) => (p.includes('*') ? globSync(p).sort() : [p]))) {
  const rows = new Map();
  for (const line of readFileSync(file, 'utf8').trim().split('\n')) { const r = JSON.parse(line), k = Math.round(r.at); rows.set(k, { ...rows.get(k), ...r }); }
  const t = [...rows].sort((a, b) => a[0] - b[0]);
  const first = (f) => t.find(([, r]) => f(r))?.[0] ?? '-';
  const maxThreads = Math.max(...t.map(([, r]) => r.threads ?? 0));
  console.log(file.replace('results/', ''),
    `| CPU 2.7코어↑ ${first((r) => r.cores >= 2.7)}초 | DB 대기 10↑ ${first((r) => r.dbWaiting >= 10)}초 | 스레드 최대 ${maxThreads}개, 처음 닿은 때 ${first((r) => r.threads >= maxThreads)}초 | 힙 2.5GB↑ ${first((r) => r.heapMB >= 2500)}초 | GC 30%↑ ${first((r) => r.gcPct >= 30)}초 | 조회 1초↑ ${first((r) => r.slotsMs >= 1000)}초 | 조회 실패 ${first((r) => r.slotsOk === false)}초 | 지표 무응답 ${first((r) => r.metrics === false)}초`,
    `| 힙 최대 ${Math.max(...t.map(([, r]) => r.heapMB ?? 0))}MB, DB 대기 최대 ${Math.max(...t.map(([, r]) => r.dbWaiting ?? 0))}`);
}
