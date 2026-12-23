package lab.checkup.result;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.function.BooleanSupplier;
import java.util.stream.IntStream;

import lab.checkup.TestcontainersConfiguration;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.amqp.core.AmqpAdmin;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Import;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.web.servlet.MockMvc;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** 접수 → 대기열 → 작업자까지 한 프로세스 안에서 이어 본다(운영에서는 접수와 작업자를 따로 띄운다) */
@SpringBootTest
@AutoConfigureMockMvc
@Import(TestcontainersConfiguration.class)
class PdfJobTests {

    @Autowired
    MockMvc mvc;
    @Autowired
    JdbcClient jdbc;
    @Autowired
    PdfJobService service;
    @Autowired
    RabbitTemplate rabbit;
    @Autowired
    AmqpAdmin broker;

    @BeforeEach
    void data() throws InterruptedException {
        await(this::queueIsEmpty);      // 앞 테스트의 메시지가 다 처리된 뒤에 데이터를 지운다
        jdbc.sql("TRUNCATE hospital, patient CASCADE").update();
        jdbc.sql("INSERT INTO hospital VALUES (1, '시험센터')").update();
        jdbc.sql("INSERT INTO patient VALUES (1, '홍길동', '1980-01-01', 'M')").update();
        jdbc.sql("INSERT INTO checkup (id, patient_id, hospital_id, checked_on) VALUES (1, 1, 1, '2026-11-02')").update();
        jdbc.sql("INSERT INTO checkup_value SELECT 1, code, high FROM check_item").update();
    }

    @Test
    void 접수는_바로_답하고_작업자가_만든_PDF_를_받는다() throws Exception {
        String job = mvc.perform(post("/results/1/pdf-jobs")).andExpect(status().isAccepted())
                .andExpect(jsonPath("$.status").value("QUEUED")).andReturn().getResponse().getHeader("Location");
        long id = Long.parseLong(job.substring(job.lastIndexOf('/') + 1));

        await(() -> statusOf(id).equals("DONE"));

        mvc.perform(get(job)).andExpect(status().isOk()).andExpect(jsonPath("$.status").value("DONE"));
        byte[] pdf = mvc.perform(get(job + "/file")).andExpect(status().isOk()).andReturn().getResponse().getContentAsByteArray();
        assertThat(new String(pdf, 0, 5, StandardCharsets.US_ASCII)).isEqualTo("%PDF-");
    }

    @Test
    void 없는_검진은_접수하지_않고_준비_전에는_파일을_주지_않는다() throws Exception {
        mvc.perform(post("/results/999/pdf-jobs")).andExpect(status().isNotFound());
        mvc.perform(get("/pdf-jobs/999")).andExpect(status().isNotFound());

        long making = insertRunning();
        mvc.perform(get("/pdf-jobs/" + making + "/file")).andExpect(status().isConflict());
    }

    @Test
    void 한꺼번에_접수해도_작업마다_한_번만_만든다() throws Exception {
        List<Long> ids = new ArrayList<>();
        try (var pool = Executors.newFixedThreadPool(8)) {
            List<Future<Long>> submits = IntStream.range(0, 24).mapToObj(i -> pool.submit(() -> service.submit(1).id())).toList();
            for (Future<Long> submit : submits) {
                ids.add(submit.get());
            }
        }

        await(() -> count("SELECT count(*) FROM pdf_job WHERE status = 'DONE'") == 24);

        assertThat(ids).doesNotHaveDuplicates();
        assertThat(count("SELECT count(*) FROM pdf_job WHERE attempts <> 1 OR file IS NULL OR published_at IS NULL")).isZero();
    }

    @Test
    void 끝난_작업의_메시지가_다시_와도_또_만들지_않는다() throws Exception {
        long id = service.submit(1).id();
        await(() -> statusOf(id).equals("DONE"));

        rabbit.convertAndSend(Messaging.EXCHANGE, Messaging.PDF_REQUESTED, String.valueOf(id));      // 브로커가 같은 메시지를 한 번 더 준 상황
        await(this::queueIsEmpty);
        Thread.sleep(500);

        assertThat(count("SELECT attempts FROM pdf_job WHERE id = " + id)).isEqualTo(1);
        assertThat(statusOf(id)).isEqualTo("DONE");
    }

    @Test
    void 만들던_작업자가_죽어_다시_온_작업은_이어서_만든다() throws Exception {
        long interrupted = insertRunning();      // 작업자가 맡은 뒤 죽은 작업

        rabbit.convertAndSend(Messaging.EXCHANGE, Messaging.PDF_REQUESTED, String.valueOf(interrupted));      // 브로커가 다른 작업자에게 다시 준다

        await(() -> statusOf(interrupted).equals("DONE"));
        assertThat(count("SELECT attempts FROM pdf_job WHERE id = " + interrupted)).isEqualTo(2);
    }

    /** 한 번 시도했고 대기열로는 이미 넘어간 작업 */
    @Test
    void 작업자를_번번이_죽인_작업은_세_번_맡긴_뒤_포기한다() throws Exception {
        long poison = insertRunning();
        jdbc.sql("UPDATE pdf_job SET attempts = 3 WHERE id = ?").param(poison).update();      // 세 번 맡았고 그때마다 작업자가 죽었다

        rabbit.convertAndSend(Messaging.EXCHANGE, Messaging.PDF_REQUESTED, String.valueOf(poison));

        await(() -> statusOf(poison).equals("FAILED"));
        assertThat(count("SELECT attempts FROM pdf_job WHERE file IS NULL AND error IS NOT NULL AND id = " + poison)).isEqualTo(3);
    }

    private long insertRunning() {
        return count("INSERT INTO pdf_job (checkup_id, attempts, status, started_at, published_at) VALUES (1, 1, 'RUNNING', now(), now()) RETURNING id");
    }

    private boolean queueIsEmpty() {
        var info = broker.getQueueInfo(Messaging.PDF_JOBS);
        return info == null || info.getMessageCount() == 0;
    }

    private String statusOf(long id) {
        return jdbc.sql("SELECT status FROM pdf_job WHERE id = ?").param(id).query(String.class).single();
    }

    private long count(String sql) {
        return jdbc.sql(sql).query(Long.class).single();
    }

    private static void await(BooleanSupplier done) throws InterruptedException {
        for (long end = System.nanoTime() + Duration.ofSeconds(60).toNanos(); !done.getAsBoolean(); Thread.sleep(50)) {
            assertThat(System.nanoTime()).as("60초 안에 끝나지 않았다").isLessThan(end);
        }
    }
}
