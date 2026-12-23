// 1초 기록을 표로 본다. 사용: node load/timeline.mjs results/….jsonl [몇 초마다]
import { readFileSync } from 'node:fs';
const [file, every = 1] = process.argv.slice(2);
const rows = new Map();
for (const line of readFileSync(file, 'utf8').trim().split('\n')) { const r = JSON.parse(line), k = Math.round(r.at); rows.set(k, { ...rows.get(k), ...r }); }
console.log('초 | 코어 | 스레드 | DB사용/대기 | 힙MB(큰 정리 뒤 남은 양) | GC% | 빈자리 조회 | PDF 대기열');
for (const [t, r] of [...rows].sort((a, b) => a[0] - b[0])) if (t % every === 0)
  console.log(`${t} | ` + (r.metrics ? `${r.cores ?? '-'} | ${r.threads ?? '-'} | ${r.dbActive ?? '-'}/${r.dbWaiting ?? '-'} | ${r.heapMB ?? '-'}(${r.liveMB ?? '-'}) | ${r.gcPct ?? '-'}` : '지표 응답 없음') + ` | ${r.slotsMs ?? '-'}ms${r.slotsOk === false ? ' 실패' : ''} | ${r.pdfWaiting ?? '-'}${r.notifyWaiting === undefined ? '' : ` (알림 ${r.notifyWaiting})`}`);
