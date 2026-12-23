package lab.checkup.result;

import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;

import com.zaxxer.hikari.HikariDataSource;
import com.zaxxer.hikari.metrics.micrometer.MicrometerMetricsTrackerFactory;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.jdbc.autoconfigure.JdbcConnectionDetails;
import org.springframework.context.SmartLifecycle;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;

/**
 * PDF 를 만드는 전용 스레드. 스레드 수가 PDF 가 한꺼번에 쓸 수 있는 CPU(코어)와 메모리의 상한이 된다.
 * DB 연결 풀도 요청 스레드와 따로 쓴다.
 */
@Component
@ConditionalOnProperty(name = "checkup.pdf.mode", havingValue = "queue")
class PdfWorkers implements SmartLifecycle {

    private static final Logger log = LoggerFactory.getLogger(PdfWorkers.class);

    /** 이 시간이 지나도 끝나지 않은 작업은 작업자가 멈춘 것으로 보고 다른 작업자가 다시 가져간다 */
    private static final int LEASE_SECONDS = 60;

    private record Claimed(long id, long checkupId, int attempts) {
    }

    private final int count;
    private final boolean alone;      // 이 프로세스 하나만 떠 있는가
    private final int maxAttempts;
    private final long crashOn;       // 시험용. 이 검진의 PDF 를 만들려고 하면 프로세스가 죽는다. 0 이면 쓰지 않는다
    private final HikariDataSource pool = new HikariDataSource();
    private final JdbcClient jdbc;
    private final ResultService results;
    private final Semaphore wake = new Semaphore(0);
    private final List<Thread> threads = new ArrayList<>();
    private volatile boolean running;

    PdfWorkers(JdbcConnectionDetails db, ResultPdfRenderer renderer, MeterRegistry meters,
               @Value("${checkup.pdf.workers}") int count, @Value("${checkup.pdf.replicas}") int replicas,
               @Value("${checkup.pdf.max-attempts}") int maxAttempts, @Value("${checkup.lab.crash-on}") long crashOn) {
        this.count = count;
        this.alone = replicas == 1;
        this.maxAttempts = maxAttempts;
        this.crashOn = crashOn;
        pool.setPoolName("pdf-workers");
        pool.setJdbcUrl(db.getJdbcUrl());
        pool.setUsername(db.getUsername());
        pool.setPassword(db.getPassword());
        pool.setMaximumPoolSize(count + 1);      // 작업자마다 1개 + 대기열 길이를 세는 지표용 1개
        pool.setMetricsTrackerFactory(new MicrometerMetricsTrackerFactory(meters));
        jdbc = JdbcClient.create(pool);
        results = new ResultService(jdbc, renderer);
        Gauge.builder("checkup.pdf.jobs.waiting", this::waiting).description("접수했지만 아직 시작하지 않은 PDF 작업").register(meters);
    }

    /** 새 작업이 들어왔다고 쉬는 작업자를 깨운다 */
    void wake() {
        if (wake.availablePermits() < count) {
            wake.release();
        }
    }

    @Override
    public void start() {
        // 프로세스가 죽을 때 만들던 작업을 다시 접수 상태로 돌린다. 하나만 떠 있을 때는 기다리지 않고 바로 돌려도 된다.
        // 여럿이 떠 있으면 다른 프로세스가 지금 만들고 있는 작업일 수 있으므로 건드리지 않는다. 죽은 쪽이 맡던 작업은 LEASE_SECONDS 뒤에 가져간다
        int requeued = alone ? jdbc.sql("UPDATE pdf_job SET status = 'QUEUED' WHERE status = 'RUNNING'").update() : 0;
        if (requeued > 0) {
            log.info("끝내지 못한 PDF 작업 {}건을 다시 접수 상태로 돌렸습니다", requeued);
        }
        wake.drainPermits();
        running = true;
        for (int i = 1; i <= count; i++) {
            threads.add(Thread.ofPlatform().name("pdf-worker-" + i).start(this::loop));
        }
    }

    @Override
    public void stop() {
        running = false;
        wake.release(count);             // 쉬는 작업자를 깨워 바로 끝내게 한다
        for (Thread thread : threads) {
            try {
                thread.join(5_000);      // 만들던 PDF 는 끝내고 멈춘다
                thread.interrupt();      // 5초 안에 못 끝낸 작업은 다음 시작 때 다시 접수된다
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
        threads.clear();
    }

    @Override
    public boolean isRunning() {
        return running;
    }

    @PreDestroy
    void close() {
        pool.close();
    }

    private void loop() {
        while (running) {
            try {
                Optional<Claimed> job = claim();
                if (job.isPresent()) {
                    work(job.get());
                } else {
                    wake.tryAcquire(1, TimeUnit.SECONDS);      // 깨워 주지 않아도 1초마다 확인한다
                }
            } catch (InterruptedException stopping) {
                return;
            } catch (Throwable trouble) {      // DB 가 잠깐 끊겨도 작업자는 죽지 않는다. 잡고 있던 작업은 LEASE_SECONDS 뒤에 다시 가져간다
                log.warn("PDF 작업자 오류. 1초 뒤 다시 시도합니다", trouble);
                try {
                    Thread.sleep(1_000);
                } catch (InterruptedException stopping) {
                    return;
                }
            }
        }
    }

    /** 작업 하나를 맡는다. 다른 작업자가 잠근 줄은 건너뛰므로 같은 작업을 둘이 만들지 않는다 */
    private Optional<Claimed> claim() {
        return jdbc.sql("""
                        UPDATE pdf_job SET status = 'RUNNING', started_at = now(), attempts = attempts + 1
                        WHERE id = (SELECT id FROM pdf_job
                                    WHERE status = 'QUEUED' OR (status = 'RUNNING' AND started_at < now() - make_interval(secs => ?))
                                    ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
                        RETURNING id, checkup_id, attempts""")
                .param(LEASE_SECONDS).query(Claimed.class).optional();
    }

    private void work(Claimed job) {
        if (job.attempts() > maxAttempts) {      // 이 작업을 맡은 프로세스가 번번이 죽었다. 또 맡으면 또 죽는다
            log.error("PDF 작업 {} 을 {}번 맡았지만 끝나지 않아 포기합니다", job.id(), maxAttempts);
            jdbc.sql("UPDATE pdf_job SET status = 'FAILED', attempts = attempts - 1, finished_at = now(), error = ? WHERE id = ?")
                    .params(maxAttempts + "번 맡았지만 끝나지 않음", job.id()).update();
            return;
        }
        if (job.checkupId() == crashOn) {      // 메모리 한도를 넘어 운영체제가 죽이는 것을 흉내 낸다. 정리할 틈이 없다
            Runtime.getRuntime().halt(137);
        }
        byte[] pdf;
        try {
            pdf = results.pdf(job.checkupId());
        } catch (RuntimeException | OutOfMemoryError failed) {      // 이 작업만 실패로 남기고 다음 작업으로 간다
            log.warn("PDF 작업 {} 실패", job.id(), failed);
            jdbc.sql("UPDATE pdf_job SET status = 'FAILED', finished_at = now(), error = ? WHERE id = ?")
                    .params(String.valueOf(failed), job.id()).update();
            return;
        }
        jdbc.sql("UPDATE pdf_job SET status = 'DONE', finished_at = now(), file = ? WHERE id = ?").params(pdf, job.id()).update();
    }

    private double waiting() {
        try {
            return jdbc.sql("SELECT count(*) FROM pdf_job WHERE status = 'QUEUED'").query(Long.class).single();
        } catch (RuntimeException dbTrouble) {
            return Double.NaN;
        }
    }
}
