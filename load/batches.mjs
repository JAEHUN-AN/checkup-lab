// 자리를 비운 동안 돌릴 측정 묶음. node load/batch.mjs <이름> 으로 실행한다.
// args 는 load/run.mjs 에 그대로 넘긴다. minutes 는 한 번 도는 데 걸리는 대략의 시간이고, 그 두 배를 넘기면 끊는다.
// DB 사고 시험. 같은 DB 모양이 이어지면 데워진 앱을 그대로 쓴다(reuse). 금방 끝나는 사고는 60초만 건다
const faults = (list) => list.map(([db, event, seconds = 90]) => ({ title: `DB ${db}: ${event}`, minutes: 5, reuse: true,
  env: { VERSION: 'v2x2', DB_SHAPE: db, EVENT: `${event}@15` }, args: ['busy', '--runs', '1', '--seconds', String(seconds), '--warm-max', '4'] }));
/** DB 모양마다 사고 없는 바쁨 부하 3번 */
const dbCost = ['one', 'async', 'sync'].map((db) => ({ title: `DB ${db}: 바쁨 3번`, env: { VERSION: 'v2x2', DB_SHAPE: db }, args: ['busy'], minutes: 8 }));
export default {
  check: {
    title: '도구 점검 (짧고 가벼운 부하로 처음부터 끝까지 한 번)',
    jobs: [
      { title: 'v2 평소 부하 20초', env: { VERSION: 'v2' }, args: ['normal', '--runs', '1', '--seconds', '20', '--warmup', '0'], minutes: 3 },
      { title: 'v3 평소 부하 20초 2번', env: { VERSION: 'v3' }, args: ['normal', '--runs', '2', '--seconds', '20', '--warmup', '0'], minutes: 4 },
    ],
  },
  'stage5-rest': {
    title: '5단계에서 다시 재지 못한 것 (작업자 설정을 고친 뒤)',
    jobs: [
      { title: 'v3 바쁨 부하 3번', env: { VERSION: 'v3' }, args: ['busy'], minutes: 8 },
      { title: 'v3 폭주 15초째에 작업자 파드 삭제', env: { VERSION: 'v3', EVENT: 'kill-worker@15' }, args: ['storm', '--runs', '1'], minutes: 8 },
    ],
  },
  'stage6-dry': {
    title: '6단계 사고 내기 점검 (예열 없이 짧게)',
    jobs: [
      ...['crash-worker', 'crash-booking', 'crash-result-api', 'rabbit-down-10', 'db-down-8', 'rollout-result-api', 'rollout-worker'].map((e) => (
        { title: `v3 ${e}`, env: { VERSION: 'v3', EVENT: `${e}@8` }, args: ['normal', '--runs', '1', '--seconds', '40', '--warmup', '0'], minutes: 4 })),
      ...['crash-app', 'redeploy-app', 'db-down-8'].map((e) => (
        { title: `v2 ${e}`, env: { VERSION: 'v2', EVENT: `${e}@8` }, args: ['normal', '--runs', '1', '--seconds', '40', '--warmup', '0'], minutes: 4 })),
    ],
  },
  stage6: {
    title: '6단계 장애 시험: 바쁨 부하 90초 중 15초째에 사고',
    jobs: [
      ...['crash-worker', 'crash-booking', 'crash-result-api', 'rabbit-down-30', 'db-down-20', 'rollout-result-api', 'rollout-worker'].map((e) => (
        { title: `v3 ${e}`, env: { VERSION: 'v3', EVENT: `${e}@15` }, args: ['busy', '--runs', '1', '--seconds', '90', '--warm-max', '4'], minutes: 6 })),
      { title: 'v3 폭주 중 crash-worker', env: { VERSION: 'v3', EVENT: 'crash-worker@15' }, args: ['storm', '--runs', '1', '--warm-max', '4'], minutes: 7 },
      ...['crash-app', 'redeploy-app', 'db-down-20'].map((e) => (
        { title: `v2 ${e}`, env: { VERSION: 'v2', EVENT: `${e}@15` }, args: ['busy', '--runs', '1', '--seconds', '90', '--warm-max', '4'], minutes: 5 })),
      { title: 'v2 폭주 중 crash-app', env: { VERSION: 'v2', EVENT: 'crash-app@15' }, args: ['storm', '--runs', '1', '--warm-max', '4'], minutes: 6 },
    ],
  },
  'stage6-fixed': {
    title: '6단계 고친 뒤: DB 가 끊기면 바로 답하고, 입구에서 다른 파드로 다시 보낸다',
    jobs: [
      { title: 'v3 db-down-20 (고친 뒤)', env: { VERSION: 'v3', EVENT: 'db-down-20@15' }, args: ['busy', '--runs', '1', '--seconds', '90', '--warm-max', '4'], minutes: 6 },
      { title: 'v3 crash-booking (고친 뒤)', env: { VERSION: 'v3', EVENT: 'crash-booking@15' }, args: ['busy', '--runs', '1', '--seconds', '90', '--warm-max', '4'], minutes: 6 },
    ],
  },
  'stage6-twin': {
    title: '6단계 비교: 서비스를 나누지 않고 모놀리스를 2개 띄우면',
    jobs: [
      { title: 'v2x2 crash-monolith', env: { VERSION: 'v2x2', EVENT: 'crash-monolith@15' }, args: ['busy', '--runs', '1', '--seconds', '90', '--warm-max', '4'], minutes: 6 },
      { title: 'v2x2 rollout-monolith', env: { VERSION: 'v2x2', EVENT: 'rollout-monolith@15' }, args: ['busy', '--runs', '1', '--seconds', '90', '--warm-max', '4'], minutes: 6 },
      { title: 'v2x2 폭주 3번', env: { VERSION: 'v2x2' }, args: ['storm'], minutes: 14 },
    ],
  },
  stage7: {
    title: '7단계 자동 확장: 같은 폭주에서 큰 작업자 1개, 작은 작업자 3개, 1~3개 자동',
    jobs: [
      { title: 'v3 폭주 3번 (큰 작업자 1개)', env: { VERSION: 'v3' }, args: ['storm'], minutes: 14 },
      { title: 'v4 폭주 3번 (작은 작업자 3개 고정)', env: { VERSION: 'v4-fixed' }, args: ['storm'], minutes: 14 },
      { title: 'v4 폭주 3번 (1~3개 자동)', env: { VERSION: 'v4-auto' }, args: ['storm'], minutes: 18 },
      { title: 'v4 바쁨 2번 (1~3개 자동)', env: { VERSION: 'v4-auto' }, args: ['busy', '--runs', '2'], minutes: 12 },
    ],
  },
  'stage7-busy': {
    title: '7단계: 노드에 여유가 있을 때 작은 작업자 1개 고정, 3개 고정, 1~3개 자동 (바쁨 부하 120초)',
    jobs: [
      { title: 'v4 바쁨 120초 2번 (1개 고정)', env: { VERSION: 'v4-one' }, args: ['busy', '--runs', '2', '--seconds', '120'], minutes: 12 },
      { title: 'v4 바쁨 120초 2번 (3개 고정)', env: { VERSION: 'v4-fixed' }, args: ['busy', '--runs', '2', '--seconds', '120'], minutes: 11 },
      { title: 'v4 바쁨 120초 2번 (1~3개 자동)', env: { VERSION: 'v4-auto' }, args: ['busy', '--runs', '2', '--seconds', '120'], minutes: 13 },
    ],
  },
  'stage6-poison': {
    title: '6단계 보강: 만드는 쪽을 계속 죽이는 PDF 한 건',
    jobs: [
      { title: 'v3 poison (3번 제한)', env: { VERSION: 'v3', EVENT: 'poison@15' }, args: ['busy', '--runs', '1', '--seconds', '90', '--warm-max', '4'], minutes: 7 },
      { title: 'v2x2 poison (3번 제한)', env: { VERSION: 'v2x2', EVENT: 'poison@15' }, args: ['busy', '--runs', '1', '--seconds', '200', '--warm-max', '4'], minutes: 9 },
      { title: 'v2 poison (3번 제한)', env: { VERSION: 'v2', EVENT: 'poison@15' }, args: ['busy', '--runs', '1', '--seconds', '90', '--warm-max', '4'], minutes: 6 },
      { title: 'v2 poison (횟수 제한 없음)', env: { VERSION: 'v2', EVENT: 'poison@15', PDF_MAX_ATTEMPTS: '1000000' }, args: ['busy', '--runs', '1', '--seconds', '90', '--warm-max', '4'], minutes: 7 },
    ],
  },
  'night-rest': {
    title: '모놀리스 2개의 폭주 10분, 오래 이어지는 부하에서 자동 확장, 주요 사고 시험 한 번 더',
    jobs: [
      { title: 'v2x2 폭주 10분', env: { VERSION: 'v2x2', DRAIN_WAIT_SEC: '1800' }, args: ['storm', '--runs', '1', '--seconds', '600'], minutes: 32 },
      { title: 'v4 바쁨 10분 (1개 고정)', env: { VERSION: 'v4-one', DRAIN_WAIT_SEC: '900' }, args: ['busy', '--runs', '1', '--seconds', '600'], minutes: 19 },
      { title: 'v4 바쁨 10분 (1~3개 자동)', env: { VERSION: 'v4-auto', DRAIN_WAIT_SEC: '900' }, args: ['busy', '--runs', '1', '--seconds', '600'], minutes: 19 },
      ...['crash-booking', 'crash-worker'].map((e) => ({ title: `v3 ${e} (한 번 더)`, env: { VERSION: 'v3', EVENT: `${e}@15` }, args: ['busy', '--runs', '1', '--seconds', '90', '--warm-max', '4'], minutes: 6 })),
      { title: 'v2x2 crash-monolith (한 번 더)', env: { VERSION: 'v2x2', EVENT: 'crash-monolith@15' }, args: ['busy', '--runs', '1', '--seconds', '90', '--warm-max', '4'], minutes: 6 },
      { title: 'v2 crash-app (한 번 더)', env: { VERSION: 'v2', EVENT: 'crash-app@15' }, args: ['busy', '--runs', '1', '--seconds', '90', '--warm-max', '4'], minutes: 5 },
    ],
  },
  'stage7-steady': {
    title: '7단계: 줄이기까지 5분을 기다리면 흔들리지 않는가',
    jobs: [{ title: 'v4 바쁨 10분 (1~3개 자동, 줄이기 5분)', env: { VERSION: 'v4-auto', DRAIN_WAIT_SEC: '900' }, args: ['busy', '--runs', '1', '--seconds', '600'], minutes: 24 }],
  },
  stage9: {      // 앱을 다시 띄우는 일이 가장 적은 순서
    title: '9단계: DB 둘에서 사고마다 멈춘 시간과 잃은 예약',
    jobs: faults([
      ['async', 'crash-db', 60], ['async', 'primary-lost-45'], ['async', 'primary-silent-80'], ['async', 'primary-isolated-30'],
      ['sync', 'primary-lost-45'], ['sync', 'primary-isolated-30'], ['sync', 'standby-lost-20', 60], ['sync', 'switchover', 60], ['sync', 'etcd-down-40'],
      ['sync-nofailsafe', 'etcd-down-40'],
      ['async-default', 'primary-lost-45'], ['async-default', 'primary-silent-80'],
      ['one', 'crash-db', 60],
    ]),
  },
  'stage9-cost': {
    title: '9단계: 사고가 없을 때의 비용 (바쁨 부하 60초 3번)',
    jobs: dbCost,
  },
  'stage9-rest': {      // 다시 잴 것과 비용. DB 모양을 바꾸는 일이 가장 적은 순서다
    // one crash-db: 처음에는 DB 주소가 바뀐 것을 클러스터가 몰랐다. etcd-down: 처음에는 판정자가 죽지 않았다(둘 다 도구 오류)
    // primary-isolated: 잃은 예약이 0건인 것이 우연이 아닌지. primary-silent: 앱의 연결 풀을 함께 적는다
    title: '9단계: 다시 잴 사고 5개와 평소 비용',
    jobs: [...faults([['one', 'crash-db', 60]]), ...dbCost, ...faults([['sync', 'primary-isolated-30'], ['sync', 'etcd-down-40'], ['sync-nofailsafe', 'etcd-down-40']]),
      ...faults([['async-default', 'primary-silent-80']]).map((j) => ({ ...j, env: { ...j.env, WATCH_POOLS: '1' } }))],
  },
  'stage9-crash': {      // 둘이 하나보다 오래 끊긴다는 뜻밖의 결과(10초 대 2초)가 우연이 아닌지
    title: '9단계: 고친 설정의 연결 풀, DB 프로세스만 죽는 사고 한 번 더',
    // primary-silent: 기본값에서는 죽은 연결이 묶여 있었다. 고친 설정에서는 풀리는지 연결 풀을 함께 적는다
    jobs: [...faults([['async', 'primary-silent-80']]).map((j) => ({ ...j, env: { ...j.env, WATCH_POOLS: '1' } })), ...faults([['async', 'crash-db', 60], ['one', 'crash-db', 60]])],
  },
  'stage6-twin-db': {
    title: '6단계: 모놀리스에도 DB 가 끊기면 바로 답하게 한 뒤',
    jobs: ['v2x2', 'v2'].map((v) => ({ title: `${v} db-down-20 (고친 뒤)`, env: { VERSION: v, EVENT: 'db-down-20@15' }, args: ['busy', '--runs', '1', '--seconds', '90', '--warm-max', '4'], minutes: 6 })),
  },
};
