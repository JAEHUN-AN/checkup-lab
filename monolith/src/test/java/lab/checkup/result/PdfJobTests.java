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

/** v2: PDF 를 접수하고 전용 작업자가 만든다 */
@SpringBootTest(properties = "checkup.pdf.mode=queue")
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
    PdfWorkers workers;

    @BeforeEach
    void data() {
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
        mvc.perform(get("/results/1/pdf")).andExpect(status().isNotFound());      // v2 에는 요청 스레드가 직접 만드는 길이 없다
    }

    @Test
    void 없는_검진은_접수하지_않고_준비_전에는_파일을_주지_않는다() throws Exception {
        mvc.perform(post("/results/999/pdf-jobs")).andExpect(status().isNotFound());
        mvc.perform(get("/pdf-jobs/999")).andExpect(status().isNotFound());

        long making = insert("'RUNNING', now()");      // 다른 작업자가 방금 만들기 시작한 작업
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
        assertThat(count("SELECT count(*) FROM pdf_job WHERE attempts <> 1 OR file IS NULL")).isZero();
    }

    @Test
    void 만들다_멈춘_작업은_다시_시작하면_이어서_만든다() throws Exception {
        workers.stop();
        long interrupted = insert("'RUNNING', now()");      // 프로세스가 죽을 때 만들던 작업

        workers.start();

        await(() -> statusOf(interrupted).equals("DONE"));
        assertThat(count("SELECT attempts FROM pdf_job WHERE id = " + interrupted)).isEqualTo(2);
    }

    @Test
    void 작업자가_끝내지_못하고_기한이_지난_작업은_다시_가져간다() throws Exception {
        long abandoned = insert("'RUNNING', now() - interval '2 minutes'");

        await(() -> statusOf(abandoned).equals("DONE"));
    }

    @Test
    void 프로세스를_번번이_죽인_작업은_세_번_맡은_뒤_포기한다() throws Exception {
        long poison = count("INSERT INTO pdf_job (checkup_id, attempts, status) VALUES (1, 3, 'QUEUED') RETURNING id");      // 세 번 맡았고 그때마다 죽었다

        await(() -> statusOf(poison).equals("FAILED"));
        assertThat(count("SELECT attempts FROM pdf_job WHERE file IS NULL AND error IS NOT NULL AND id = " + poison)).isEqualTo(3);
    }

    /** 한 번 시도한 작업을 넣는다 */
    private long insert(String statusAndStartedAt) {
        return count("INSERT INTO pdf_job (checkup_id, attempts, status, started_at) VALUES (1, 1, " + statusAndStartedAt + ") RETURNING id");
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
