package lab.checkup.result;

import java.util.Optional;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.amqp.rabbit.annotation.RabbitListener;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;

/**
 * 대기열에서 작업을 꺼내 PDF 를 만든다. 끝까지 처리해야 브로커에 "받았다"고 답하므로,
 * 만드는 도중에 죽으면 브로커가 같은 작업을 다른 작업자에게 다시 준다. 그래서 같은 작업이 두 번 올 수 있다.
 */
@Component
@ConditionalOnProperty(name = "checkup.worker.enabled", havingValue = "true", matchIfMissing = true)
class PdfWorker {

    private static final Logger log = LoggerFactory.getLogger(PdfWorker.class);

    private record Claimed(long checkupId, int attempts) {
    }

    private final JdbcClient jdbc;
    private final ResultService results;
    private final int maxAttempts;
    private final long crashOn;      // 시험용. 이 검진의 PDF 를 만들려고 하면 프로세스가 죽는다. 0 이면 쓰지 않는다

    PdfWorker(JdbcClient jdbc, ResultService results, @Value("${checkup.worker.max-attempts}") int maxAttempts, @Value("${checkup.lab.crash-on}") long crashOn) {
        this.jdbc = jdbc;
        this.results = results;
        this.maxAttempts = maxAttempts;
        this.crashOn = crashOn;
    }

    /** concurrency = 이 프로세스가 동시에 만드는 PDF 수 */
    @RabbitListener(queues = Messaging.PDF_JOBS, concurrency = "${checkup.worker.concurrency}")
    void make(String jobId) throws InterruptedException {
        long id = Long.parseLong(jobId);
        try {
            // 이미 끝난 작업이 다시 온 것이면 아무것도 하지 않는다
            Optional<Claimed> job = jdbc.sql("""
                            UPDATE pdf_job SET status = 'RUNNING', started_at = now(), attempts = attempts + 1
                            WHERE id = ? AND status NOT IN ('DONE', 'FAILED') RETURNING checkup_id, attempts""")
                    .param(id).query(Claimed.class).optional();
            if (job.isEmpty()) {
                return;
            }
            if (job.get().attempts() > maxAttempts) {      // 이 작업을 맡은 작업자가 번번이 죽었다. 또 맡으면 또 죽는다
                log.error("PDF 작업 {} 을 {}번 맡겼지만 끝나지 않아 포기합니다", id, maxAttempts);
                jdbc.sql("UPDATE pdf_job SET status = 'FAILED', attempts = attempts - 1, finished_at = now(), error = ? WHERE id = ?")
                        .params(maxAttempts + "번 맡겼지만 끝나지 않음", id).update();
                return;
            }
            if (job.get().checkupId() == crashOn) {      // 메모리 한도를 넘어 운영체제가 죽이는 것을 흉내 낸다. 정리할 틈이 없다
                Runtime.getRuntime().halt(137);
            }
            byte[] pdf;
            try {
                pdf = results.pdf(job.get().checkupId());
            } catch (DataAccessException dbTrouble) {
                throw dbTrouble;
            } catch (RuntimeException | OutOfMemoryError failed) {      // 이 작업만 실패로 남기고 다음 작업으로 간다
                log.warn("PDF 작업 {} 실패", id, failed);
                jdbc.sql("UPDATE pdf_job SET status = 'FAILED', finished_at = now(), error = ? WHERE id = ?")
                        .params(String.valueOf(failed), id).update();
                return;
            }
            jdbc.sql("UPDATE pdf_job SET status = 'DONE', finished_at = now(), file = ? WHERE id = ?").params(pdf, id).update();
        } catch (DataAccessException dbTrouble) {      // DB 가 끊겼다. 잠시 쉬고 작업을 대기열로 돌려보낸다(예외를 던지면 브로커가 다시 준다)
            log.warn("PDF 작업 {} 을 처리하지 못해 대기열로 돌려보냅니다: {}", id, dbTrouble.toString());
            Thread.sleep(1_000);
            throw dbTrouble;
        }
    }
}
