// 시험 밖에서 누가 CPU 와 메모리를 썼는지 잰다. 시작과 끝에 한 번씩 읽어 그 사이의 평균 코어 수로 바꾼다.
//  - 노트북 전체: 윈도우가 센 CPU 시간
//  - 가상 머신: Docker 와 WSL 배포판이 함께 쓰는 가상 머신 하나(vmmemWSL). 윈도우 쪽 다른 프로그램 = 노트북 전체 - 가상 머신
//  - 컨테이너별, Ubuntu 배포판: 가상 머신 안의 cgroup 기록. 배포판과 컨테이너가 커널 하나를 같이 쓰므로 한 곳에서 모두 보인다
// 읽지 못한 값은 비워 둔다. 측정 자체를 멈추게 하지 않는다.
import { execFileSync, spawn } from 'node:child_process';
import { cpus, freemem } from 'node:os';

const run = (cmd, args, timeout = 20_000) => execFileSync(cmd, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).replace(/\0/g, '');
const powershell = (script, timeout) => run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], timeout).trim();

const VM = 'head -1 /proc/stat; for f in /sys/fs/cgroup/docker/*/cpu.stat; do d=${f%/cpu.stat}; echo "c ${d##*/} $(head -1 $f)"; done; '
  + 'for s in user.slice system.slice; do echo "u $s $(head -1 /sys/fs/cgroup/$s/cpu.stat 2>/dev/null)"; done';
const VMMEM = "$s=(Get-Counter '\\Process(vmmemwsl)\\% Processor Time').CounterSamples[0]; \"$($s.RawValue) $($s.Timestamp100NSec)\"";
const INPUT = `Add-Type -Namespace Lab -Name Idle -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
[DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
public static uint Seconds() { LASTINPUTINFO i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i); GetLastInputInfo(ref i); return ((uint)Environment.TickCount - i.dwTime) / 1000; }
'@
[Lab.Idle]::Seconds()`;

/** 이 프로젝트가 띄운 컨테이너. 나머지는 다른 일로 본다 */
/** 컨테이너 하나가 쓴 CPU 와 메모리 기록을 가상 머신 쪽에서 읽는다. 안에 cat 도 없는 이미지(etcd)에 쓴다 */
export function outsideStat(container, file) {
  const id = execFileSync('docker', ['inspect', '-f', '{{.Id}}', container], { encoding: 'utf8' }).trim();
  return execFileSync('wsl.exe', ['-d', 'docker-desktop', 'sh'], { encoding: 'utf8', input: `cat /sys/fs/cgroup/docker/${id}/${file}\n`, stdio: ['pipe', 'pipe', 'ignore'], timeout: 20_000 });
}
export const OURS = /^(k3d-checkup-|checkup-lab-)/;
export const freeGB = () => freemem() / 2 ** 30;

/** 마지막 키보드·마우스 입력 뒤 흐른 초. 읽지 못하면 undefined */
export function inputIdleSeconds() {
  try { const n = Number(powershell(INPUT, 30_000)); return Number.isFinite(n) ? n : undefined; } catch { return undefined; }
}

/** 지금까지 쓴 CPU 시간의 누계. 두 번 읽어 between 에 넘긴다. 한 번에 약 2초 걸린다 */
export function snapshot() {
  const s = { host: cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, all: a.all + Object.values(c.times).reduce((x, y) => x + y) }), { idle: 0, all: 0 }) };
  try {
    // 스크립트는 표준 입력으로 넘긴다. 인자로 넘기면 wsl.exe 가 바깥 셸에서 $변수를 먼저 풀어 버려 엉뚱한 파일을 읽는다
    const at = Date.now(), lines = execFileSync('wsl.exe', ['-d', 'docker-desktop', 'sh'], { input: `${VM}\n`, encoding: 'utf8', timeout: 15_000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      .replace(/\0/g, '').trim().split('\n');
    if (!/^cpu\s/.test(lines[0]) || lines.slice(1).some((l) => l.trim() && !/^[cu] \S+( usage_usec \d+)?$/.test(l.trim()))) throw new Error('가상 머신에서 읽은 값의 모양이 다르다');
    const j = lines[0].trim().split(/\s+/).slice(1).map(Number);      // user nice system idle iowait irq softirq steal
    const usec = (l) => Number(l.split(' ')[3] ?? 0) / 1e6;
    s.vm = { at, busy: (j[0] + j[1] + j[2] + j[5] + j[6] + j[7]) / 100,
      containers: Object.fromEntries(lines.filter((l) => l.startsWith('c ')).map((l) => [l.split(' ')[1], usec(l)])),
      ubuntu: lines.filter((l) => l.startsWith('u ')).reduce((a, l) => a + usec(l), 0) };
  } catch { /* Docker 가 꺼져 있거나 답이 늦다 */ }
  try {
    const [raw, stamp] = powershell(VMMEM, 20_000).split(' ').map(Number);
    if (Number.isFinite(raw) && Number.isFinite(stamp)) s.vmmem = { cpu: raw / 1e7, at: stamp / 1e7 };
  } catch { /* 가상 머신이 없다 */ }
  return s;
}

/**
 * CPU 가 얼마나 빠르게 돌았는지 5초마다 적는다(기준 속도 = 100%). 같은 노트북도 온도와 전력에 따라 속도가 달라져
 * 다른 시간대에 잰 결과를 바로 견줄 수 없다. 끝내면 그 사이의 중앙값을 돌려준다.
 */
export function watchSpeed() {
  const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-Counter '\\Processor Information(_Total)\\% Processor Performance' -SampleInterval 5 -Continuous | ForEach-Object { [math]::Round($_.CounterSamples[0].CookedValue) }"],
  { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.on('error', () => { /* 속도를 못 적어도 측정은 계속한다 */ });
  return async () => {
    await new Promise((r) => setTimeout(r, 300));      // 부하 도구가 도는 동안 쌓인 출력을 읽을 틈
    child.kill();
    const v = out.split(/\s+/).map(Number).filter((n) => n > 0).sort((a, b) => a - b);
    return v.length ? v[v.length >> 1] : undefined;
  };
}

function containerNames() {
  try { return Object.fromEntries(run('docker', ['ps', '-a', '--no-trunc', '--format', '{{.ID}} {{.Names}}']).trim().split('\n').map((l) => l.split(' '))); } catch { return {}; }
}

/**
 * 두 시점 사이에 쓴 평균 코어 수.
 * extraOurs: 그 사이에 떴다가 사라져 기록에 남지 않은 우리 컨테이너(부하 도구)가 쓴 코어 수
 */
export function between(a, b, extraOurs = 0) {
  const out = { freeGB: freeGB() };
  out.host = (1 - (b.host.idle - a.host.idle) / (b.host.all - a.host.all || 1)) * cpus().length;
  if (a.vmmem && b.vmmem && b.vmmem.at > a.vmmem.at) {
    out.vm = (b.vmmem.cpu - a.vmmem.cpu) / (b.vmmem.at - a.vmmem.at);
    out.windows = Math.max(0, out.host - out.vm);
  }
  if (a.vm && b.vm && b.vm.at > a.vm.at) {
    const sec = (b.vm.at - a.vm.at) / 1000, names = containerNames(), top = [];
    let ours = extraOurs, others = 0;
    for (const [id, cpu] of Object.entries(b.vm.containers)) {
      const used = (cpu - (a.vm.containers[id] ?? 0)) / sec, name = names[id] ?? id.slice(0, 12);
      if (OURS.test(name)) ours += used;
      else { others += used; if (used >= 0.05) top.push(`${name} ${used.toFixed(2)}`); }
    }
    out.ours = ours;
    out.others = others;
    out.otherNames = top;
    out.ubuntu = (b.vm.ubuntu - a.vm.ubuntu) / sec;
    out.vmRest = (b.vm.busy - a.vm.busy) / sec - ours - others - out.ubuntu;      // 커널과 Docker 자체가 쓴 몫
  }
  return out;
}
