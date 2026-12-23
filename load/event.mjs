// 부하 도중에 일부러 사고를 낸다. run.mjs 가 부하를 걸기 직전에 따로 띄운다(부하 도구가 도는 동안 run.mjs 는 멈춰 있다).
// 사용: node load/event.mjs <이름[-멈춰 둘 초]> <몇 초 뒤에> <기록 파일>      예: node load/event.mjs db-down-20 15 results/x-event.jsonl
// 무엇을 언제 했는지 한 줄씩 적는다. at 은 이 PC 의 시각(밀리초)이다.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { box, call, healthy, other, primary } from './pg.mjs';

const [name, after, file] = process.argv.slice(2), startedAt = Date.now();
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 330_000 });
const docker = (...args) => run('docker', args);
const kubectl = (...args) => run('kubectl', ['--context', 'k3d-checkup', '-n', 'checkup', ...args]);
const TWO = (process.env.DB_SHAPE ?? 'one') !== 'one';      // DB 를 둘로 띄운 시험
const DB = 'checkup-lab-db-1', RABBIT = 'checkup-lab-rabbitmq-1', APP = 'checkup-lab-app-1', NODE = 'k3d-checkup-agent-0';

/**
 * 파드 안의 자바 프로세스를 SIGKILL 로 죽인다. 정리할 틈이 없다. 메모리 부족으로 죽거나 장비 전원이 나간 것과 같다.
 * 컨테이너 안에서는 1번 프로세스를 죽일 수 없으므로 노드에서 보낸다. 파드가 여럿이면 하나만 죽인다.
 */
function crashPod(app) {
  const pod = kubectl('get', 'pods', '-l', `app.kubernetes.io/name=${app}`, '-o', 'jsonpath={.items[0].metadata.name}').trim();
  docker('exec', NODE, 'sh', '-c', `c=$(crictl ps -q --label io.kubernetes.pod.name=${pod} | head -1) && kill -9 $(crictl inspect --output go-template --template '{{.info.pid}}' $c)`);
  return pod;
}
/** 컨테이너의 첫 프로세스를 SIGKILL 로 죽인다. docker kill 은 사람이 멈춘 것으로 쳐서 다시 뜨지 않으므로 밖에서 프로세스를 직접 죽인다 */
function crash(container) {
  const pid = docker('inspect', '-f', '{{.State.Pid}}', container).trim();
  docker('run', '--rm', '--privileged', '--pid=host', '--user', '0', '--entrypoint', 'sh', 'grafana/k6:1.8.3', '-c', `kill -9 ${pid}`);
}
/** 앱이 오는 망에서의 주소. 판정자처럼 그 망에 없는 컨테이너는 빈 글자다 */
const ip = (container) => docker('inspect', '-f', '{{with index .NetworkSettings.Networks "checkup-lab_default"}}{{.IPAddress}}{{end}}', container).trim();
/** 정말 죽었는지 본다. 죽지 않았으면 이 시험은 아무 사고도 없던 시험이다 */
const dead = async (container) => {
  for (let i = 0; i < 30; i++) { if (docker('inspect', '-f', '{{.State.Running}}', container).trim() === 'false') return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error(`${container} 가 죽지 않았다`);
};
/** 컨테이너를 죽였다가 다시 켠다. 주소가 바뀌었으면 클러스터에 새 주소를 알려 준다 */
function outage(container, label, seconds) {
  let before;
  return [
    [0, `${label} 를 죽임`, async () => { before = ip(container); docker('kill', container); await dead(container); }],
    [seconds, `${label} 를 다시 켬`, () => {
      docker('start', container);
      const now = ip(container);
      if (now !== before) { run(process.execPath, ['deploy/v3.mjs', 'link']); return `주소가 ${before} 에서 ${now} 로 바뀌어 다시 이어 줌`; }
    }],
  ];
}
// ---- DB 를 둘로 띄운 시험. 부하를 걸기 전에 누가 주인인지 물어 둔다. 사고를 낸 뒤에는 바뀐다
const main = TWO ? primary() : undefined, standby = main && other(main);
/**
 * 하나뿐인 DB 의 프로세스를 죽인다. Docker 가 다시 띄우면서 주소가 바뀔 수 있는데, 실제 장비라면 주소는 그대로다.
 * 클러스터가 옛 주소를 찾아 헤매지 않게 바로 새 주소를 적어 준다. 그래도 앱이 그 사이 옛 주소로 건 연결은 드라이버의 기본값(10초)을 다 채우고서야
 * 포기한다(DB 는 2.3초 만에 돌아왔는데 앱은 10.4초에 이어졌다). 실험 환경이 만든 값이므로 주소가 바뀐 시험은 실패로 적어 결과로 쓰지 않는다
 */
function crashOnly() {
  const look = () => docker('inspect', '-f', '{{.RestartCount}} {{.State.Running}}', DB).trim().split(' ');
  let before, count;
  return [
    [0, 'DB 프로세스를 죽임', () => { before = ip(DB); [count] = look(); crash(DB); }],
    [0, 'DB 주소를 다시 이어 줌', async () => {
      for (let i = 0; i < 200; i++) {
        const [n, running] = look(), now = ip(DB);
        if (n !== count && running === 'true' && /^\d/.test(now)) {
          if (now === before) return '주소가 그대로다';
          kubectl('patch', 'endpointslice', 'db-external', '--type=json', '-p', JSON.stringify([{ op: 'replace', path: '/endpoints/0/addresses/0', value: now }]));
          throw new Error(`주소가 ${before} 에서 ${now} 로 바뀌었다. 이어 주기는 했지만 실제 장비라면 없을 일이라 쓰지 않는다`);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('DB 가 다시 뜨지 않았다');
    }],
  ];
}
/** 컨테이너의 망 카드를 내리거나 올린다. 랜선이 뽑힌 것과 같아서 상대에게 끊겼다는 신호가 가지 않는다 */
function cable(name, networks, state) {
  const info = JSON.parse(docker('inspect', box(name)))[0].NetworkSettings.Networks;
  const script = networks.map((n) => `d=$(ip -o -4 addr show | awk '$4 ~ /^${info[n].IPAddress.replaceAll('.', '\\.')}\\// {print $2}') && ip link set $d ${state}`)
    .concat(state === 'up' && networks.includes(OUT) ? [`ip route replace default via ${info[OUT].Gateway}`] : []).join(' && ');
  docker('run', '--rm', '--network', `container:${box(name)}`, '--cap-add', 'NET_ADMIN', '--user', '0', '--entrypoint', 'sh', 'grafana/k6:1.8.3', '-c', script);
}
const OUT = 'checkup-lab_default', IN = 'checkup-lab_dbnet';      // 앱이 오는 망, DB 둘과 판정자만 쓰는 망
const unplug = (name, networks, label, seconds) => [
  [0, `${label} (${name}) 끊음`, () => cable(name, networks, 'down')],
  [seconds, `${name} 다시 이음`, () => cable(name, networks, 'up')],
];
/** 사고 뒤에 둘 다 정상으로 돌아온 때를 적는다 */
const whenHealthy = [[0, '다시 둘이 됨', async () => { for (let i = 0; i < 300 && !healthy(); i++) await new Promise((r) => setTimeout(r, 500)); if (!healthy()) throw new Error('돌아오지 않음'); }]];

const rollout = (deployment) => [
  [0, `${deployment} 배포 시작`, () => { kubectl('rollout', 'restart', `deployment/${deployment}`); }],
  [0, `${deployment} 배포 끝`, () => { kubectl('rollout', 'status', `deployment/${deployment}`, '--timeout=300s'); }],
];

const EVENTS = {
  'kill-worker': () => [[0, 'PDF 작업자 파드를 유예 없이 지움', () => { kubectl('delete', 'pod', '-l', 'app.kubernetes.io/name=pdf-worker', '--grace-period=0', '--force'); }]],
  'crash-worker': () => [[0, 'PDF 작업자 프로세스를 죽임', () => crashPod('pdf-worker')]],
  'crash-booking': () => [[0, '예약 서비스 2개 중 1개의 프로세스를 죽임', () => crashPod('booking')]],
  'crash-result-api': () => [[0, '결과지 접수 프로세스를 죽임', () => crashPod('result-api')]],
  // 부하가 쓰지 않는 번호(1~5000 밖)의 검진이다. 앱은 PDF_CRASH_ON 에 적힌 이 번호를 만들려고 하면 죽는다
  poison: () => [[0, '만들 때마다 프로세스를 죽이는 PDF 한 건을 접수', () => run('curl', ['-s', '-m', '15', '-X', 'POST', '-o', process.platform === 'win32' ? 'NUL' : '/dev/null', '-w', '%{http_code}',
    `${/^(v[34]|v2x2)/.test(process.env.VERSION ?? '') ? 'http://127.0.0.1:8200' : 'http://127.0.0.1:8100'}/results/6000/pdf-jobs`])]],
  'crash-monolith': () => [[0, '모놀리스 2개 중 1개의 프로세스를 죽임', () => crashPod('monolith')]],
  'crash-app': () => [[0, '모놀리스 프로세스를 죽임', () => crash(APP)]],
  // DB 프로세스만 죽인다. 장비는 멀쩡하다. 하나면 Docker 가, 둘이면 Patroni 가 다시 띄운다
  'crash-db': () => (TWO ? [[0, `주 DB(${main}) 프로세스를 죽임`, () => docker('exec', box(main), 'sh', '-c', 'kill -9 $(head -1 /var/lib/postgresql/data/pgdata/postmaster.pid)')], ...whenHealthy]
    : crashOnly()),
  // 주 DB 장비가 통째로 죽었다가 N초 뒤에 돌아온다. 프로세스가 끝나면서 연결은 바로 끊긴다
  'primary-lost': (sec) => [...outage(box(main), `주 DB(${main}) 장비`, sec ?? 45), ...whenHealthy],
  // 주 DB 의 랜선이 모두 뽑혔다가 N초 뒤에 이어진다. 앱은 연결이 끊긴 것을 모른다
  'primary-silent': (sec) => [...unplug(main, [OUT, IN], '주 DB 의 네트워크를 모두', sec ?? 45), ...whenHealthy],
  // 주 DB 가 대기 DB·판정자와만 끊긴다. 앱과는 이어져 있다
  'primary-isolated': (sec) => [...unplug(main, [IN], '주 DB 와 대기 DB·판정자 사이를', sec ?? 30), ...whenHealthy],
  'standby-lost': (sec) => [...outage(box(standby), `대기 DB(${standby}) 장비`, sec ?? 45), ...whenHealthy],
  'etcd-down': (sec) => [...outage(box('etcd'), '판정자(etcd)', sec ?? 40), ...whenHealthy],
  // 점검하려고 일부러 주인을 바꾼다
  switchover: () => [[0, `주인을 ${main} 에서 ${standby} 로 바꾸기`, () => { const r = call(main, 'switchover', { method: 'POST', body: { leader: main, candidate: standby }, seconds: 60 }); return typeof r === 'string' ? r : JSON.stringify(r); }], ...whenHealthy],
  'rabbit-down': (sec) => outage(RABBIT, 'RabbitMQ', sec ?? 30),
  'db-down': (sec) => outage(DB, 'DB', sec ?? 20),
  'rollout-booking': () => rollout('booking'),
  'rollout-result-api': () => rollout('result-api'),
  'rollout-worker': () => rollout('pdf-worker'),
  'rollout-monolith': () => rollout('monolith'),
  'redeploy-app': () => [
    [0, '모놀리스 재배포 시작', () => { docker('compose', 'up', '-d', '--no-deps', '--force-recreate', 'app'); }],
  ],
};

const [, base, seconds] = name.match(/^(.*?)(?:-(\d+))?$/);
const make = EVENTS[base];
if (!make) throw new Error(`모르는 사고 이름: ${name}. 쓸 수 있는 것: ${Object.keys(EVENTS).join(', ')}`);
const wait = (until) => new Promise((r) => setTimeout(r, Math.max(0, until - Date.now())));
const zero = startedAt + Number(after) * 1000;
for (const [offset, label, act] of make(seconds && Number(seconds))) {
  await wait(zero + offset * 1000);
  let at = Date.now(), note, ok = true;
  try { note = await act(); if (/죽임|끊음|다시 둘이/.test(label)) at = Date.now(); } catch (e) { ok = false; note = `${e.stderr || e.message}`.slice(0, 400); }
  appendFileSync(file, JSON.stringify({ at, done: Date.now(), label, ok, note: note || undefined }) + '\n');
}
