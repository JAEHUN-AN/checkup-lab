package lab.checkup.booking;

import java.util.List;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.context.SmartLifecycle;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * 아웃박스에 적힌 메시지를 브로커로 보낸다. 브로커가 받았다고 확인한 뒤에야 보냈다고 표시하므로,
 * 중간에 죽으면 같은 메시지를 다시 보낼 수 있다(적어도 한 번). 받는 쪽이 중복을 견뎌야 한다.
 */
@Component
class OutboxRelay implements SmartLifecycle {

    private static final Logger log = LoggerFactory.getLogger(OutboxRelay.class);

    private record Row(long id, String routingKey, String payload) {
    }

    private final JdbcClient jdbc;
    private final RabbitTemplate rabbit;
    private final TransactionTemplate tx;
    private final Semaphore wake = new Semaphore(0);
    private volatile boolean running;      // 스레드를 띄우기 전에 켠다. 스레드 변수로 판단하면 변수에 담기기 전에 돈 스레드가 바로 끝나 버린다
    private Thread thread;

    OutboxRelay(JdbcClient jdbc, RabbitTemplate rabbit, TransactionTemplate tx) {
        this.jdbc = jdbc;
        this.rabbit = rabbit;
        this.tx = tx;
    }

    /** 새 메시지가 적혔으니 바로 보내라고 깨운다 */
    void wake() {
        if (wake.availablePermits() == 0) {
            wake.release();
        }
    }

    @Override
    public void start() {
        running = true;
        thread = Thread.ofPlatform().name("outbox-relay").start(this::loop);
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
                    wake.tryAcquire(200, TimeUnit.MILLISECONDS);      // 깨워 주지 않아도 0.2초마다 확인한다
                }
            } catch (InterruptedException stopping) {
                return;
            } catch (RuntimeException trouble) {      // 브로커나 DB 가 잠깐 끊겼다. 메시지는 아웃박스에 그대로 있다
                log.warn("메시지를 보내지 못했습니다. 1초 뒤 다시 시도합니다: {}", trouble.toString());
                try {
                    Thread.sleep(1_000);
                } catch (InterruptedException stopping) {
                    return;
                }
            }
        }
    }

    /** 예약 서비스가 여러 개 떠 있어도 서로 잠근 줄은 건너뛰므로 같은 묶음을 동시에 보내지 않는다 */
    private int sendBatch() {
        List<Row> rows = jdbc.sql("""
                        SELECT id, routing_key, payload FROM outbox WHERE sent_at IS NULL
                        ORDER BY id LIMIT 200 FOR UPDATE SKIP LOCKED""")
                .query(Row.class).list();
        if (rows.isEmpty()) {
            return 0;
        }
        rabbit.invoke(broker -> {
            rows.forEach(row -> broker.convertAndSend(Messaging.EXCHANGE, row.routingKey(), row.payload()));
            broker.waitForConfirmsOrDie(5_000);
            return null;
        });
        jdbc.sql("UPDATE outbox SET sent_at = now() WHERE id IN (:ids)").param("ids", rows.stream().map(Row::id).toList()).update();
        return rows.size();
    }
}
