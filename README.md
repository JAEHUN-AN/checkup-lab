# checkup-lab

건강검진 예약(가볍고 급함)과 결과지 PDF(무겁고 덜 급함)를 한 프로세스에서 돌려 무너뜨리고, 서비스 분리로 해결하는 학습 프로젝트. 단계별 도식은 [웹페이지](https://jaehun-an.github.io/checkup-lab/#stage-1)에서 본다. 계획과 측정값은 [PLAN.md](PLAN.md), 도식의 원본은 [docs/index.html](docs/index.html)에 있다.

**결론 한 줄**: 이 크기의 서비스라면 무거운 일을 대기열로 떼어 낸 모놀리스를 2개 띄우는 것으로 충분하다. 나누는 이유는 속도가 아니라 한쪽의 사고를 가두는 데 있다. 근거는 PLAN 14절.

데이터는 모두 가짜다. 로그인이 없으므로 이 PC 밖에 열지 않는다.

## 버전

같은 코드에서 설정으로 고른다.

| 버전 | PDF 를 만드는 방식 | 켜는 값 |
|---|---|---|
| v1 | 요청한 스레드가 끝까지 만들어 돌려준다 | 기본값 (`PDF_MODE=inline`) |
| v2 | 접수만 하고 바로 답한다. 전용 작업자 스레드가 만들고, 밀린 작업은 DB 에 쌓인다 | `PDF_MODE=queue`. 작업자 수는 `PDF_WORKERS`(기본 2) |
| v2x2 | v2 를 쿠버네티스에 2개 띄운다 | 아래 "앱의 모양 바꾸기" 의 `monolith-2` |
| v3 | 예약, 결과지 접수, PDF 작업자, 알림을 따로 띄우고 RabbitMQ 로 잇는다 | `node deploy/v3.mjs up` |
| v4 | 작은 PDF 작업자를 밀린 작업 수에 따라 1~3개로 바꾼다 | 아래 "앱의 모양 바꾸기" 의 `auto` |

## 실행 (Docker Desktop 이 떠 있어야 한다)

1. `.env.example` 을 `.env` 로 복사하고 비밀번호를 넣는다.
2. `monolith` 폴더에서 `.\gradlew.bat bootJar`
3. 이 폴더에서 `docker compose up -d --build`
4. 결과지 보기(v1): http://127.0.0.1:8100/results/1/pdf

v2 로 띄우려면 PowerShell 에서 `$env:PDF_MODE='queue'; docker compose up -d app`.
멈추기는 `docker compose stop`, 데이터까지 지우고 처음부터 하려면 `docker compose down -v`.

## 확인

- 테스트: `monolith` 폴더에서 `.\gradlew.bat test` (13개), `services` 폴더에서 `.\gradlew.bat test` (15개). 시험용 DB 와 RabbitMQ 컨테이너를 자동으로 띄운다
- 요청당 CPU 측정: `node load/unit-cost.mjs` (v1 전용, 약 1분. 앱을 켠 직후에는 두 배 넘게 나오니 데운 뒤 잰다)

## 부하 시험

- `node load/run.mjs busy`: 앱을 다시 켜고 데운 뒤 60초씩 3번 걸고 편차를 계산한다(6~8분). **예약과 PDF 작업 데이터를 비우고 시작한다.**
- v2 는 PowerShell 에서 `$env:VERSION='v2'; node load/run.mjs storm`. 끝나면 `Remove-Item Env:VERSION`
- 부하는 `normal`, `busy`, `storm` 세 가지. 횟수와 시간은 `--runs 1 --seconds 30`
- 시험용 환경 변수: `PDF_RATE`(초당 PDF 건수), `THREADS`(요청 스레드 수), `DB_POOL`(DB 연결 수), `PDF_WORKERS`(v2 작업자 수), `DUMP_AT=3,6,10`(그 초에 요청 스레드가 하던 일을 기록)
- 지표 화면: http://127.0.0.1:3300/d/checkup
- 결과는 `results/`, 무너졌을 때의 앱 로그는 `results/evidence/`

결과를 보는 도구 (파일 이름에 `*` 를 쓸 수 있다)

| 명령 | 보여 주는 것 |
|---|---|
| `node load/summary.mjs results/v1-storm-*.json` | 시험별 성공률과 응답 시간 요약 |
| `node load/timeline.mjs results/이름-1.jsonl 5` | 5초 간격의 CPU, 스레드, DB 연결, 메모리, PDF 대기열 |
| `node load/first.mjs results/v1-storm-*.jsonl` | 자원마다 처음 한계에 닿은 시각 |
| `node load/threads.mjs results/이름-1.jsonl` | 요청 스레드가 하던 일 (`DUMP_AT` 을 준 시험만) |
| `node load/idle-memory.mjs` | 부하가 없을 때 모양마다 쓰는 메모리 (약 12분, 직접 띄우고 잰다) |

## API

| 요청 | 하는 일 |
|---|---|
| `GET /hospitals/{id}/slots?date=2027-01-04` | 빈자리 조회 |
| `POST /bookings` `{"slotId":1,"patientId":1}` | 예약. 정원이 찼거나 이미 예약했으면 409 |
| `DELETE /bookings/{id}` | 취소 |
| `GET /results/{검진번호}/pdf` | v1: 결과지 PDF (검진번호 1~5000) |
| `POST /results/{검진번호}/pdf-jobs` | v2: PDF 접수. 202 와 작업 번호를 준다 |
| `GET /pdf-jobs/{작업번호}` | v2: 상태 (`QUEUED`, `RUNNING`, `DONE`, `FAILED`) |
| `GET /pdf-jobs/{작업번호}/file` | v2: 다 만든 PDF. 준비되기 전에는 409 |

## v3 (서비스 분리, k3d)

| 명령 | 하는 일 |
|---|---|
| `cd services && ./gradlew build` | 서비스 3개 빌드와 테스트 15개 |
| `node deploy/v3.mjs up` | DB 와 RabbitMQ 를 켜고, k3d 클러스터를 만들거나 다시 켠 뒤 배포 |
| `node deploy/v3.mjs images` | 고친 서비스의 이미지를 다시 넣고 재시작 |
| `node deploy/v3.mjs status` | 파드와 노드 상태 |
| `k3d cluster stop checkup` 다음 `docker compose --profile v3 stop` | 멈추기. 지우지 않고 메모리 약 4GB 를 돌려준다 |
| `node deploy/v3.mjs down` | 클러스터 삭제 |

요청 주소는 http://127.0.0.1:8200 이다. 측정은 `VERSION=v3 node load/run.mjs storm` 처럼 한다. 폭주 10분은 `DRAIN_WAIT_SEC=1800 VERSION=v3 node load/run.mjs storm --runs 1 --seconds 600` 으로 잰다(밀린 PDF 를 끝낼 때까지 약 30분).

이미지를 넣은 뒤 앱 노드에 정말 들어갔는지 층까지 대조한다. `k3d image import` 는 실패해도 성공으로 끝나는 일이 있다(PLAN 12.3).

### 앱의 모양 바꾸기

`node deploy/v3.mjs workers <모양>` 다음에 그 버전으로 잰다. `up` 은 늘 `v3` 모양으로 되돌린다.

| 모양 | 뜻 | 잴 때 |
|---|---|---|
| `v3` | 큰 PDF 작업자 1개 | `VERSION=v3` |
| `small-1`, `small-3` | 작은 작업자를 그 수로 고정 | `VERSION=v4-one`, `VERSION=v4-fixed` |
| `auto` | 작은 작업자를 1~3개로 자동. 처음 한 번 KEDA 를 설치한다 | `VERSION=v4-auto` |
| `monolith-2` | 서비스를 모두 내리고 모놀리스 2개 | `VERSION=v2x2` |

### 부하 도중에 사고 내기

`EVENT=db-down-20@15 VERSION=v3 node load/run.mjs busy --runs 1 --seconds 90` 은 부하 15초째에 DB 를 20초 동안 죽인다. 잃은 것, 끊긴 시간, 초 단위 처리량이 결과에 남는다.

| 사고 | 하는 일 |
|---|---|
| `crash-worker`, `crash-booking`, `crash-result-api`, `crash-monolith`, `crash-app` | 그 프로세스 하나를 정리할 틈 없이 죽인다. `crash-app` 은 v2 |
| `kill-worker` | 작업자 파드를 유예 없이 지운다 |
| `rabbit-down-30`, `db-down-20` | 그 초 동안 죽였다가 다시 켠다 |
| `rollout-booking`, `rollout-result-api`, `rollout-worker`, `rollout-monolith`, `redeploy-app` | 다시 배포한다. `redeploy-app` 은 v2 |
| `poison` | 만들 때마다 프로세스를 죽이는 PDF 를 한 건 접수한다 |

### DB 를 둘로 띄우기

모놀리스 2개(`workers monolith-2`)에서만 쓴다. 처음 한 번은 DB 하나에 있던 데이터를 옮겨 담는다. 비밀번호 두 개(`PG_SUPER_PASSWORD`, `PG_REPL_PASSWORD`)는 스크립트가 `.env` 에 만들어 넣는다. 결과는 PLAN 16절.

| 명령 | 하는 일 |
|---|---|
| `node deploy/v3.mjs db async` | DB 둘. 대기 DB 가 받아 적기를 기다리지 않는다. 주 DB 만 따로 끊기는 사고에서는 그사이 확정한 예약을 잃는다(재 보니 1,300건 안팎) |
| `node deploy/v3.mjs db sync` | DB 둘. 대기 DB 가 받아 적어야 예약을 확정한다. **권하는 모양**: 재 본 사고 다섯 가지에서 확정한 예약을 하나도 잃지 않았고, 평소에는 예약 한 건이 2~4ms 늦어진다 |
| `node deploy/v3.mjs db async-default` | 시간 설정과 앱의 연결 설정을 기본값으로 둔 것. 견주려고 남겨 둔다. 네트워크가 말없이 끊기면 DB 가 넘어간 뒤에도 PDF 가 끝까지 멈춘다 |
| `node deploy/v3.mjs db one` | 다시 DB 하나로 |
| `curl -s http://127.0.0.1:18081/cluster` | 지금 누가 주인인지, 대기 DB 가 얼마나 뒤처졌는지 |

`DB_SHAPE=sync EVENT=primary-lost-45@15 VERSION=v2x2 node load/run.mjs busy --runs 1 --seconds 90` 처럼 잰다. 확정이라고 답한 예약을 DB 와 한 건씩 맞춰, 잃은 것과 번호가 다시 나간 것을 센다. `WATCH_POOLS=1` 을 더하면 앱이 쥔 DB 연결 수도 2초마다 남긴다(`load/pools.mjs`).

동기 복제가 예약을 얼마나 늦추는지는 `node load/sync-cost.mjs` 로 잰다. 비동기와 동기를 20초씩 번갈아 재서 노트북의 다른 일이 양쪽에 똑같이 섞이게 한다(약 7분, 모놀리스 2개와 `db async` 가 떠 있어야 한다).

| 사고 | 하는 일 |
|---|---|
| `crash-db` | (주) DB 프로세스만 죽인다. DB 가 하나일 때도 쓸 수 있다 |
| `primary-lost-45`, `standby-lost-20` | 주 DB, 대기 DB 컨테이너를 통째로 죽였다가 그 초 뒤에 켠다 |
| `primary-silent-80` | 주 DB 의 네트워크를 모두 끊는다. 앱은 연결이 끊긴 것을 모른다 |
| `primary-isolated-30` | 주 DB 를 대기 DB·판정자와만 끊는다. 앱과는 이어져 있다 |
| `etcd-down-40` | 판정자를 죽인다 |
| `switchover` | 점검하듯 주인을 바꾼다 |

측정 사이에 가상 머신의 캐시를 비울 때는 `sync` 를 부르지 않고 제한 시간을 건다(PLAN 11.6).

```
timeout 40 wsl.exe -d docker-desktop sh -c "echo 1 > /proc/sys/vm/drop_caches; echo 1 > /proc/sys/vm/compact_memory"
```

## 자리를 비운 동안 자동으로 재기

같은 노트북에서 다른 일을 하면 측정이 흔들린다. 컨테이너의 CPU·메모리 설정은 상한선이지 예약이 아니라서 막아 주지 못한다. 그래서 측정을 묶음으로 걸어 두고 자리를 비운 동안 돌린다.

| 명령 | 하는 일 |
|---|---|
| `node load/batch.mjs` | 묶음 목록 |
| `node load/batch.mjs <묶음>` | 키보드·마우스 입력이 10분 멈추고 노트북이 한가해지면 시작 |
| `node load/batch.mjs <묶음> --now` | 입력이 멈추기를 기다리지 않고 CPU 와 메모리만 보고 시작 |

- **시작 조건**: 노트북 CPU 2코어 이하, 다른 컨테이너와 Ubuntu 배포판이 각각 0.3코어 이하, 여유 메모리 5GB 이상(우리 컨테이너가 이미 떠 있으면 2.5GB). 두 번 잇달아 채워야 시작하고, 시험마다 다시 본다.
- **방해 판정**: 회차마다 시험 밖에서 쓴 CPU 와 여유 메모리를 잰다(`load/host.mjs`). 다른 컨테이너나 Ubuntu 배포판이 0.3코어 이상 쓰거나, 윈도우 쪽 다른 프로그램이 쉴 때보다 2코어 이상 쓰거나, 여유 메모리가 0.8GB 아래로 내려가면 그 시도를 버리고 다시 잰다(기본 2번까지). 사고 시험은 예약이 다시 이어지고 5초 뒤까지의 메모리만 본다. 죽었던 DB 가 돌아와 제 파일을 다시 읽느라 쓰는 메모리는 시험의 일부이기 때문이다. 사고를 내는 단계가 하나라도 실패한 시도도 버린다. 버린 결과는 `results/evidence/disturbed/` 로 옮긴다.
- **끝나면** 클러스터와 컨테이너를 멈추고 `results/batch-<시각>.md` 에 보고서를 남긴다. 진행 기록은 `results/batch-<시각>.log`.
- 도는 동안 노트북이 절전에 들어가지 않게 붙잡는다. 전원을 연결하고 덮개는 열어 둔다.
- 묶음은 `load/batches.mjs` 에 적는다. `check` 는 도구 점검용이다(약 6분, 가벼운 부하).
- 윈도우 쪽 기준은 조용한 밤에 잰 값에 맞췄다(부하만으로 폭주 때 1.3코어 오른다).
- 회차마다 "CPU 속도"도 남긴다(기준 속도 = 100%). 온도와 전력에 따라 달라지므로 버전 비교는 같은 때에 잰 것끼리 한다.
