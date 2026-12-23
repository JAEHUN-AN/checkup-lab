package lab.checkup.result;

import static org.assertj.core.api.Assertions.assertThat;

import lab.checkup.TestcontainersConfiguration;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Import;
import org.springframework.jdbc.core.simple.JdbcClient;

/** 같은 앱을 2개 띄웠을 때: 하나가 다시 떠도 다른 하나가 만들고 있는 작업을 빼앗지 않는다 */
@SpringBootTest(properties = {"checkup.pdf.mode=queue", "checkup.pdf.replicas=2"})
@Import(TestcontainersConfiguration.class)
class PdfJobReplicasTests {

    @Autowired
    JdbcClient jdbc;
    @Autowired
    PdfWorkers workers;

    @Test
    void 다시_시작해도_다른_프로세스가_만들고_있는_작업은_건드리지_않는다() throws Exception {
        jdbc.sql("TRUNCATE hospital, patient CASCADE").update();
        jdbc.sql("INSERT INTO hospital VALUES (1, '시험센터')").update();
        jdbc.sql("INSERT INTO patient VALUES (1, '홍길동', '1980-01-01', 'M')").update();
        jdbc.sql("INSERT INTO checkup (id, patient_id, hospital_id, checked_on) VALUES (1, 1, 1, '2026-11-02')").update();
        workers.stop();
        long othersJob = jdbc.sql("INSERT INTO pdf_job (checkup_id, attempts, status, started_at) VALUES (1, 1, 'RUNNING', now()) RETURNING id").query(Long.class).single();

        workers.start();
        Thread.sleep(1_500);      // 작업자는 1초마다 일거리를 찾는다

        assertThat(jdbc.sql("SELECT status || ' ' || attempts FROM pdf_job WHERE id = ?").param(othersJob).query(String.class).single()).isEqualTo("RUNNING 1");
    }
}
