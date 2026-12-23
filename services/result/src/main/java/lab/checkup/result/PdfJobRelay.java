package lab.checkup.result;

import java.util.List;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.SmartLifecycle;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * 접수한 작업을 대기열로 넘긴다. 브로커가 받았다고 확인한 뒤에야 넘겼다고 표시하므로
 * 브로커가 죽어 있어도 접수는 계속 받을 수 있고, 살아나면 밀린 작업이 넘어간다.
 */
@Component
@ConditionalOnProperty(name = "checkup.api.enabled", havingValue = "true", matchIfMissing = true)
class PdfJobRelay implements SmartLifecycle {

    private static final Logger log = LoggerFactory.getLogger(PdfJobRelay.class);

    private final JdbcClient jdbc;
    private final RabbitTemplate rabbit;
    private final TransactionTemplate tx;
    private final Semaphore wake = new Semaphore(0);
    private volatile boolean running;      // 스레드를 띄우기 전에 켠다. 스레드 변수로 판단하면 변수에 담기기 전에 돈 스레드가 바로 끝나 버린다
    private Thread thread;

    PdfJobRelay(JdbcClient jdbc, RabbitTemplate rabbit, TransactionTemplate tx) {
        this.jdbc = jdbc;
        this.rabbit = rabbit;
        this.tx = tx;
    }

    void wake() {
        if (wake.availablePermits() == 0) {
            wake.release();
        }
    }

    @Override
    public void start() {
        running = true;
        thread = Thread.ofPlatform().name("pdf-job-relay").start(this::loop);
    }

    @Override
    public void stop() {
        running = false;
        if (thread != null) {
            thread.interrupt();
        }
    }

    @Override
    public boolean isRunning() {
        return running;
    }

    private void loop() {
        while (running) {
            try {
                Integer sent = tx.execute(status -> sendBatch());
                if (sent == null || sent == 0) {
                    wake.tryAcquire(200, TimeUnit.MILLISECONDS);
                }
            } catch (InterruptedException stopping) {
                return;
            } catch (RuntimeException trouble) {      // 브로커나 DB 가 잠깐 끊겼다. 작업은 DB 에 그대로 있다
                log.warn("PDF 작업을 대기열로 넘기지 못했습니다. 1초 뒤 다시 시도합니다: {}", trouble.toString());
                try {
                    Thread.sleep(1_000);
                } catch (InterruptedException stopping) {
                    return;
                }
            }
        }
    }

    private int sendBatch() {
        List<Long> ids = jdbc.sql("SELECT id FROM pdf_job WHERE published_at IS NULL ORDER BY id LIMIT 200 FOR UPDATE SKIP LOCKED")
                .query(Long.class).list();
        if (ids.isEmpty()) {
            return 0;
        }
        rabbit.invoke(broker -> {
            ids.forEach(id -> broker.convertAndSend(Messaging.EXCHANGE, Messaging.PDF_REQUESTED, String.valueOf(id)));
            broker.waitForConfirmsOrDie(5_000);
            return null;
        });
        jdbc.sql("UPDATE pdf_job SET published_at = now() WHERE id IN (:ids)").param("ids", ids).update();
        return ids.size();
    }
}
