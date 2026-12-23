// 시험 결과 파일을 한 줄씩 요약한다. 사용: node load/summary.mjs results/a.json results/b.json
import { globSync, readFileSync } from 'node:fs';
const pct = (ok, rate, sec) => rate ? `${((ok / (rate * sec)) * 100).toFixed(1)}%` : '-';
const ms = (x) => x?.p50 === undefined ? '-' : `${x.p50.toFixed(0)}/${x.p95.toFixed(0)}`;
for (const file of process.argv.slice(2).flatMap((p) => (p.includes('*') ? globSync(p).sort() : [p]))) {
  const j = JSON.parse(readFileSync(file));
  console.log(`${file}  예열 ${j.warmCosts?.map((x) => x.toFixed(0)).join('→') ?? ''}`);
  j.results.forEach((r, i) => console.log(`  ${i + 1}회 성공 예약 ${pct(r.booking.ok, r.rate.booking, j.seconds)} 조회 ${pct(r.slots.ok, r.rate.slots, j.seconds)} PDF ${pct(r.pdf.ok, r.rate.pdf, j.seconds)}`
    + ` | 응답 50/95% ms 예약 ${ms(r.booking)} 조회 ${ms(r.slots)} PDF ${ms(r.pdf)} | 앱 ${r.appCores.toFixed(2)}코어 제한 ${(r.appThrottled * 100).toFixed(0)}% DB ${r.dbCores.toFixed(2)} k6 ${r.k6Cores.toFixed(2)} 노트북 ${(r.laptop * 100).toFixed(0)}%`
    + ` | 실패 ${r.failed} 못 보냄 ${r.dropped} | ${r.recovered ? '회복' : '무너짐'} | 정원 초과 ${r.overbooked} 합계 차이 ${r.countGap} | 여유 ${r.freeGB.toFixed(1)}GB`
    + (r.pdfJobs ? ` | PDF 작업 ${JSON.stringify(r.pdfJobs)} 비우기 ${r.drainSeconds?.toFixed(0)}초` : '')));
}
