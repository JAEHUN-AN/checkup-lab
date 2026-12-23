// v3 를 k3d 에 올리고 내린다. 몇 번을 실행해도 같은 상태가 된다.
// 사용: node deploy/v3.mjs up       인프라(DB·메시지 큐) → 클러스터 → 이미지 → 배포
//       node deploy/v3.mjs images   서비스 코드를 고친 뒤 이미지만 다시 넣고 재시작 (먼저 services 폴더에서 gradlew bootJar)
//       node deploy/v3.mjs status   파드 상태
//       node deploy/v3.mjs workers v3|small-3|auto|monolith-2   앱의 모양을 바꾼다. v3 = 큰 PDF 작업자 1개, small-3 = 작은 작업자 3개,
//                                   auto = 대기열을 보고 작은 작업자 1~3개(v4), monolith-2 = 서비스를 모두 내리고 모놀리스 2개(v2x2)
//       node deploy/v3.mjs db one|async|sync   DB 를 하나로 두거나 둘로 띄운다(9단계). 모놀리스 2개(monolith-2)에서만 쓴다
//       node deploy/v3.mjs link     DB 와 메시지 큐의 주소를 클러스터에 다시 알려 준다 (컨테이너를 껐다 켜서 주소가 바뀌었을 때)
//       node deploy/v3.mjs down     클러스터 삭제 (DB 와 메시지 큐의 데이터는 남는다)
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { box, call, other, primary, waitHealthy } from '../load/pg.mjs';

const CLUSTER = 'checkup', CONTEXT = `k3d-${CLUSTER}`, NETWORK = 'checkup-lab_default', APP_NODE = `k3d-${CLUSTER}-agent-0`;
const APP_CPUS = '3', APP_MEMORY = '4g';      // 앱 합계 자원. v1·v2 의 앱 컨테이너와 같다
const SERVICES = { booking: 'booking_svc', result: 'result_svc', notify: 'notify_svc' };      // 데이터베이스 → 그 DB 만 쓰는 계정
const IMAGES = { 'checkup-booking:v3': 'services/booking', 'checkup-result:v3': 'services/result', 'checkup-notification:v3': 'services/notification' };
const DEPLOYMENTS = ['booking', 'result-api', 'pdf-worker', 'notification'];

const run = (cmd, args, input) => execFileSync(cmd, args, { encoding: 'utf8', input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'inherit'], maxBuffer: 1 << 26 });
const say = (text) => console.log(`\n== ${text}`);
const kubectl = (args, input) => run('kubectl', ['--context', CONTEXT, ...args], input);
const psql = (script, db = 'checkup') => run('docker', ['compose', 'exec', '-T', 'db', 'psql', '-U', 'checkup', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAt', '-f', '-'], script);

/** .env 에 없는 비밀번호는 임의 값으로 채운다. 값은 화면에 찍지 않는다 */
function secrets() {
  const env = Object.fromEntries((existsSync('.env') ? readFileSync('.env', 'utf8') : '').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  if (!env.DB_PASSWORD) throw new Error('.env 에 DB_PASSWORD 가 없습니다. .env.example 을 복사해 채우세요');
  for (const key of ['BOOKING_DB_PASSWORD', 'RESULT_DB_PASSWORD', 'NOTIFY_DB_PASSWORD', 'RABBIT_PASSWORD', 'PG_SUPER_PASSWORD', 'PG_REPL_PASSWORD']) {
    if (!env[key]) {
      env[key] = randomBytes(18).toString('base64url');
      appendFileSync('.env', `${readFileSync('.env', 'utf8').endsWith('\n') ? '' : '\n'}${key}=${env[key]}\n`);
      console.log(`.env 에 ${key} 를 새로 만들었습니다`);
    }
  }
  return env;
}

function infra(env) {
  say('DB 와 메시지 큐 (Docker Compose)');
  run('docker', ['compose', '--profile', 'v3', 'up', '-d', '--wait', 'db', 'rabbitmq']);
  for (const [db, user] of Object.entries(SERVICES)) {      // 서비스마다 데이터베이스와 계정을 따로 둔다. 남의 DB 에는 접속하지 못한다
    psql(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${user}') THEN CREATE ROLE ${user} LOGIN; END IF; END $$;
ALTER ROLE ${user} PASSWORD '${env[`${db.toUpperCase()}_DB_PASSWORD`]}';
SELECT 'CREATE DATABASE ${db} OWNER ${user}' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${db}') \\gexec
REVOKE CONNECT ON DATABASE ${db} FROM PUBLIC;
`);
  }
  console.log(psql("SELECT string_agg(datname || ' (' || pg_get_userbyid(datdba) || ')', ', ' ORDER BY datname) FROM pg_database WHERE datname IN ('booking', 'result', 'notify');").trim());
}

/** 앱 노드가 자리를 잡을 때까지 기다린다. 클러스터를 켠 직후에는 노드 컨테이너가 몇 번 다시 떠서, 그 틈에 이미지를 넣으면 실패한다 */
function nodeReady() {
  for (let i = 0, ok = 0; i < 120; i++) {
    try { execFileSync('docker', ['exec', APP_NODE, 'crictl', 'info'], { stdio: 'ignore' }); ok++; } catch { ok = 0; }
    if (ok >= 5) return;      // 5초 동안 이어서 답해야 떠 있는 것으로 본다
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  throw new Error(`${APP_NODE} 가 2분 안에 준비되지 않았습니다`);
}

function cluster() {
  say('k3d 클러스터');
  const found = JSON.parse(run('k3d', ['cluster', 'list', '-o', 'json'])).find((c) => c.name === CLUSTER);
  if (found && found.serversRunning === 0) {      // k3d cluster stop 으로 멈춰 둔 것은 다시 켠다
    run('k3d', ['cluster', 'start', CLUSTER, '--wait', '--timeout', '240s']);
  }
  if (!found) {
    run('k3d', ['cluster', 'create', CLUSTER, '--network', NETWORK, '--api-port', '127.0.0.1:6550', '-p', '127.0.0.1:8200:80@loadbalancer',
      '--agents', '1', '--agents-memory', APP_MEMORY, '--k3s-node-label', 'role=app@agent:0', '--wait', '--timeout', '240s']);
  }
  nodeReady();
  // 앱 노드에는 앱 파드만 올린다. 쿠버네티스 자체 파드(DNS, Traefik 등)가 앱 몫의 CPU 를 쓰지 않게 한다
  run('kubectl', ['--context', CONTEXT, 'taint', 'nodes', APP_NODE, 'dedicated=app:NoSchedule', '--overwrite']);
  run('kubectl', ['--context', CONTEXT, 'delete', 'pods', '-n', 'kube-system', '--field-selector', `spec.nodeName=${APP_NODE}`, '--ignore-not-found']);
  run('docker', ['update', '--cpus', APP_CPUS, APP_NODE]);      // 앱 파드가 도는 노드 전체를 3코어로 묶는다
  console.log(`앱 노드 ${APP_NODE}: ${APP_CPUS}코어, ${APP_MEMORY}`);
}

/** 클러스터 밖에 있는 DB 와 메시지 큐를 안에서 이름(db, rabbitmq, 둘로 띄웠으면 db1·db2)으로 부를 수 있게 한다 */
function external() {
  const ip = (container) => run('docker', ['inspect', '-f', `{{(index .NetworkSettings.Networks "${NETWORK}").IPAddress}}`, container]).trim();
  const link = (name, container, port) => `apiVersion: v1
kind: Service
metadata: {name: ${name}, namespace: checkup}
spec:
  ports: [{name: main, port: ${port}}]
---
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: ${name}-external
  namespace: checkup
  labels: {kubernetes.io/service-name: ${name}}
addressType: IPv4
ports: [{name: main, port: ${port}}]
endpoints: [{addresses: ["${ip(container)}"]}]
---
`;
  const up = run('docker', ['ps', '--format', '{{.Names}}']).split(/\r?\n/);      // 떠 있는 것만 잇는다. 멈춘 컨테이너에는 주소가 없다
  const targets = [['db', 'checkup-lab-db-1', 5432], ['rabbitmq', 'checkup-lab-rabbitmq-1', 5672], ['db1', box('pg1'), 5432], ['db2', box('pg2'), 5432]];
  kubectl(['apply', '-f', '-'], targets.filter(([, container]) => up.includes(container)).map((t) => link(...t)).join(''));
}

/**
 * 이미지를 클러스터에 넣고, 앱 노드에 정말 들어갔는지 층(layer)을 대조한다.
 * k3d image import 는 한 노드에서 실패해도 성공으로 끝난다. 태그가 같으면 옛 코드가 조용히 계속 돈다(6단계에서 한 번 겪었다).
 */
function importImages(tags) {
  const layers = (cmd) => { try { return JSON.parse(execFileSync('docker', cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).join(); } catch { return ''; } };
  const missing = () => tags.filter((t) => layers(['image', 'inspect', t, '--format', '{{json .RootFS.Layers}}'])
    !== layers(['exec', APP_NODE, 'crictl', 'inspecti', '-o', 'go-template', '--template', '{{json .info.imageSpec.rootfs.diff_ids}}', `docker.io/library/${t}`]));
  let left = missing();
  for (let i = 1; left.length && i <= 3; i++) {
    run('k3d', ['image', 'import', '-c', CLUSTER, ...left]);
    left = missing();
    if (left.length) console.log(`${i}번째 시도에서 들어가지 않음: ${left.join(', ')}`);
  }
  if (left.length) throw new Error(`앱 노드에 이미지를 넣지 못했습니다: ${left.join(', ')}`);
  console.log(`앱 노드의 이미지 확인: ${tags.join(', ')}`);
}

function images() {
  say('이미지 빌드와 클러스터에 넣기');
  for (const [tag, dir] of Object.entries(IMAGES)) {
    if (!existsSync(`${dir}/build/libs/app.jar`)) throw new Error(`${dir}/build/libs/app.jar 가 없습니다. services 폴더에서 gradlew bootJar 를 먼저 실행하세요`);
    run('docker', ['build', '-q', '-t', tag, dir]);
  }
  importImages(Object.keys(IMAGES));
}

function deploy(env) {
  say('배포');
  kubectl(['apply', '-f', 'k8s/00-namespace.yaml']);
  const data = ['BOOKING_DB_PASSWORD', 'RESULT_DB_PASSWORD', 'NOTIFY_DB_PASSWORD', 'RABBIT_PASSWORD'].map((k) => `  ${k}: "${env[k]}"`).join('\n');
  kubectl(['apply', '-f', '-'], `apiVersion: v1\nkind: Secret\nmetadata: {name: checkup-secrets, namespace: checkup}\nstringData:\n${data}\n`);
  external();
  kubectl(['apply', '-f', 'k8s/']);
}

function wait() {
  for (const name of DEPLOYMENTS) kubectl(['rollout', 'status', `deployment/${name}`, '-n', 'checkup', '--timeout=300s']);
  status();
}

function status() {
  console.log(kubectl(['get', 'pods', '-n', 'checkup', '-o', 'wide']));
  console.log('요청 주소: http://127.0.0.1:8200  (예: /hospitals/1/slots?date=2027-01-04)');
}

/** 대기열 길이로 파드 수를 바꿔 주는 도구(KEDA). 앱 노드가 아니라 쿠버네티스 관리 노드에서 돈다 */
const KEDA = 'https://github.com/kedacore/keda/releases/download/v2.21.2/keda-2.21.2-core.yaml';
function keda() {
  if (kubectl(['get', 'namespaces', '-o', 'name']).split('\n').includes('namespace/keda')) return;
  say('KEDA 설치');
  kubectl(['apply', '--server-side', '-f', KEDA]);
  for (const name of ['keda-operator', 'keda-metrics-apiserver']) kubectl(['rollout', 'status', `deployment/${name}`, '-n', 'keda', '--timeout=300s']);
}
const inNamespace = (...args) => kubectl([...args, '-n', 'checkup']);
const ready = (name) => inNamespace('rollout', 'status', `deployment/${name}`, '--timeout=300s');
/** 내린 파드가 다 사라질 때까지 기다린다. 남아 있으면 새 파드가 들어갈 메모리가 없다 */
function gone(names) {
  for (let i = 0; i < 90; i++) {
    if (!inNamespace('get', 'pods', '-l', `app.kubernetes.io/name in (${names.join(',')})`, '-o', 'name').trim()) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  throw new Error(`${names.join(', ')} 파드가 90초 안에 내려가지 않았습니다`);
}
function workers(mode) {
  const size = mode.match(/^small-(\d+)$/)?.[1];
  if (!['v3', 'auto', 'monolith-2'].includes(mode) && !size) throw new Error('모양은 v3, small-<개수>, auto, monolith-2 중 하나입니다');
  if (kubectl(['get', 'crd', '-o', 'name']).includes('scaledobjects.keda.sh')) inNamespace('delete', 'scaledobject', 'pdf-worker', '--ignore-not-found', '--wait=true');
  if (mode === 'monolith-2') {
    inNamespace('scale', 'deployment', ...DEPLOYMENTS, '--replicas=0');
    gone(DEPLOYMENTS);
    run('docker', ['build', '-q', '-t', 'checkup-monolith', 'monolith']);
    importImages(['checkup-monolith:latest']);
    kubectl(['apply', '-f', '-'], `apiVersion: v1\nkind: Secret\nmetadata: {name: checkup-monolith, namespace: checkup}\nstringData:\n  DB_PASSWORD: "${secrets().DB_PASSWORD}"\n`);
    kubectl(['apply', '-f', 'k8s/v2/']);
    ready('monolith');
  } else {
    inNamespace('delete', 'deployment', 'monolith', '--ignore-not-found', '--wait=true');
    gone(['monolith']);
    kubectl(['apply', '-f', 'k8s/']);      // 개수와 작업자 모양이 모두 v3 로 돌아온다
    if (mode !== 'v3') inNamespace('patch', 'deployment', 'pdf-worker', '--patch-file', 'k8s/v4/worker-small.yaml');
    if (size) inNamespace('scale', 'deployment/pdf-worker', `--replicas=${size}`);
    for (const name of DEPLOYMENTS) ready(name);
  }
  if (mode === 'auto') {
    keda();
    const host = `amqp://checkup:${secrets().RABBIT_PASSWORD}@rabbitmq.checkup.svc.cluster.local:5672/`;
    kubectl(['apply', '-f', '-'], `apiVersion: v1\nkind: Secret\nmetadata: {name: checkup-rabbit-url, namespace: checkup}\nstringData:\n  host: "${host}"\n`);
    kubectl(['apply', '-f', 'k8s/v4/autoscale.yaml']);
    inNamespace('wait', '--for=condition=Ready', 'scaledobject/pdf-worker', '--timeout=120s');
  }
  console.log(`앱 모양: ${mode}`);
}

/**
 * DB 를 하나로 둘지 둘로 둘지. 둘이면 Patroni 가 주인을 정하고, 앱은 두 주소를 모두 알고 주인에게만 붙는다.
 * watch: 주인이 사라진 것을 알아채는 빠르기. ttl(초) 동안 주인이 이름을 갱신하지 못하면 대기 DB 가 주인이 된다. 20초가 정할 수 있는 가장 짧은 값이다
 * options: 앱의 DB 연결 설정. 기본값은 답 없는 연결을 끝없이 기다린다. socketTimeout(초)이 그것을 끊는다
 */
const DEFAULT_WATCH = { ttl: 30, loop_wait: 10, retry_timeout: 10 }, QUICK_WATCH = { ttl: 20, loop_wait: 5, retry_timeout: 5 };
const FIND_PRIMARY = '?targetServerType=primary', GIVE_UP = `${FIND_PRIMARY}&connectTimeout=2&socketTimeout=5&tcpKeepAlive=true&hostRecheckSeconds=2`;
const DB_SHAPES = {
  one: {},
  'async-default': { watch: DEFAULT_WATCH, sync: false, failsafe: false, options: FIND_PRIMARY },
  async: { watch: QUICK_WATCH, sync: false, failsafe: true, options: GIVE_UP },
  sync: { watch: QUICK_WATCH, sync: true, failsafe: true, options: GIVE_UP },
  'sync-nofailsafe': { watch: QUICK_WATCH, sync: true, failsafe: false, options: GIVE_UP },      // 판정자(etcd)가 죽으면 주인이 물러난다
};
function database(name) {
  const shape = DB_SHAPES[name];
  if (!shape) throw new Error(`DB 모양은 ${Object.keys(DB_SHAPES).join(', ')} 중 하나입니다`);
  if (!inNamespace('get', 'deployment', 'monolith', '--ignore-not-found', '-o', 'name').trim()) throw new Error('먼저 node deploy/v3.mjs workers monolith-2 를 실행하세요');
  if (name === 'one') run('docker', ['compose', 'up', '-d', '--wait', 'db']);
  else twoDatabases(shape);
  external();
  inNamespace('set', 'env', 'deployment/monolith', ...(name === 'one' ? ['DB_HOSTS-', 'DB_OPTIONS-'] : ['DB_HOSTS=db1:5432,db2:5432', `DB_OPTIONS=${shape.options}`]));
  ready('monolith');
  run('docker', ['compose', '--profile', 'ha', 'stop', ...(name === 'one' ? ['pg1', 'pg2', 'etcd'] : ['db'])]);      // 쓰지 않는 쪽은 내려 메모리를 비운다
  console.log(`DB 모양: ${name}`);
}
function twoDatabases({ watch, sync, failsafe }) {
  const { DB_PASSWORD } = secrets();
  run('docker', ['compose', '--profile', 'ha', 'up', '-d', '--build', '--wait', 'etcd', 'pg1', 'pg2']);
  waitHealthy();
  const main = primary(), ask = (sql, db = 'postgres') => run('docker', ['exec', '-i', box(main), 'psql', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAt', '-f', '-'], sql).trim();
  if (ask("SELECT count(*) FROM pg_database WHERE datname = 'checkup'") === '0') {      // 처음 띄웠다. DB 하나로 재던 데이터를 그대로 옮긴다
    say('DB 하나에 있던 데이터를 옮기기');
    run('docker', ['compose', 'up', '-d', '--wait', 'db']);
    ask(`CREATE ROLE checkup SUPERUSER LOGIN PASSWORD '${DB_PASSWORD}';`);
    ask('CREATE DATABASE checkup OWNER checkup;');
    execFileSync('docker', ['exec', '-e', 'PGPASSWORD', box(main), 'bash', '-o', 'pipefail', '-c', 'pg_dump -h db -U checkup checkup | psql -q -v ON_ERROR_STOP=1 -U checkup -d checkup > /dev/null'],
      { env: { ...process.env, PGPASSWORD: DB_PASSWORD }, stdio: ['ignore', 'inherit', 'inherit'] });
    ask('ANALYZE;', 'checkup');
  }
  const config = { ...watch, synchronous_mode: sync, failsafe_mode: failsafe };
  if (!call(main, 'config', { method: 'PATCH', body: config })?.ttl) throw new Error('Patroni 설정을 바꾸지 못했습니다');
  waitHealthy(sync);
  console.log(`주 DB ${main}, 대기 DB ${other(main)}, 설정 ${JSON.stringify(config)}`);
}

const command = process.argv[2];
if (command === 'up') {
  const env = secrets();
  infra(env);
  cluster();
  images();
  deploy(env);
  workers('v3');      // 전에 다른 모양으로 두고 멈췄더라도 늘 v3 에서 시작한다
  wait();
} else if (command === 'prepare') {      // 서비스 이미지 없이 인프라와 클러스터만
  infra(secrets());
  cluster();
} else if (command === 'images') {
  images();
  kubectl(['rollout', 'restart', 'deployment', '-n', 'checkup', ...DEPLOYMENTS]);
  wait();
} else if (command === 'status') {
  status();
} else if (command === 'link') {
  external();
} else if (command === 'workers') {
  workers(process.argv[3] ?? '');
} else if (command === 'db') {
  database(process.argv[3] ?? '');
} else if (command === 'down') {
  run('k3d', ['cluster', 'delete', CLUSTER]);
  console.log('클러스터를 지웠습니다. DB 와 메시지 큐는 docker compose --profile v3 stop 으로 멈춥니다');
} else {
  console.log('사용: node deploy/v3.mjs up | images | status | workers v3|small-3|auto|monolith-2 | db one|async|sync | link | down');
}
