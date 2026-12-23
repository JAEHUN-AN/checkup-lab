// 1초 기록 속의 스레드 요약(dump)을 표로 본다. 사용: node load/threads.mjs results/….jsonl
import { globSync, readFileSync } from 'node:fs';
for (const file of process.argv.slice(2).flatMap((p) => (p.includes('*') ? globSync(p).sort() : [p]))) {
  console.log(file);
  for (const line of readFileSync(file, 'utf8').trim().split('\n')) {
    const r = JSON.parse(line);
    if (r.dump === null) console.log(`  ${r.at}초: 스레드 정보를 받지 못함`);
    else if (r.dump) console.log(`  ${r.at}초: ` + Object.entries(r.dump).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(' | '));
  }
}
