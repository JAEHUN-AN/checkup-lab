package lab.checkup;

import java.sql.DriverManager;
import java.time.Duration;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Import;
import org.springframework.test.web.servlet.MockMvc;
import org.testcontainers.postgresql.PostgreSQLContainer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;

/** DB 가 끊긴 동안 요청을 기다리게 하지 않는다 */
@SpringBootTest(properties = {"checkup.pdf.mode=queue", "DB_WAIT_MS=2000"})
@AutoConfigureMockMvc
@Import(TestcontainersConfiguration.class)
class DbBreakerTests {

    private static final String ANY = "/hospitals/1/slots?date=2027-01-04";

    @Autowired
    MockMvc mvc;
    @Autowired
    PostgreSQLContainer postgres;

    @Test
    void DB_가_끊기면_바로_503_으로_답하고_돌아오면_다시_받는다() throws Exception {
        assertThat(ask()).isEqualTo(200);

        allowConnections(false);
        try {
            // 끊긴 연결을 하나씩 확인하며 실패하고, 연결이 다 없어지면 한 번만 2초를 기다린 뒤 문을 닫는다.
            // 문이 없으면 요청마다 2초씩 기다려 100초가 넘게 걸린다
            long started = System.nanoTime();
            for (int i = 0; i < 60; i++) {
                assertThat(ask()).isEqualTo(503);
            }
            assertThat(Duration.ofNanos(System.nanoTime() - started)).isLessThan(Duration.ofSeconds(4));
        } finally {
            allowConnections(true);
        }

        long until = System.nanoTime() + Duration.ofSeconds(10).toNanos();
        while (ask() != 200 && System.nanoTime() < until) {
            Thread.sleep(100);
        }
        assertThat(ask()).isEqualTo(200);
    }

    private int ask() throws Exception {
        return mvc.perform(get(ANY)).andReturn().getResponse().getStatus();
    }

    /** 앱이 쓰는 데이터베이스에 접속하지 못하게 막고, 이미 맺은 연결도 끊는다 */
    private void allowConnections(boolean allowed) throws Exception {
        String database = postgres.getDatabaseName();
        try (var admin = DriverManager.getConnection(postgres.getJdbcUrl().replace("/" + database, "/postgres"), postgres.getUsername(), postgres.getPassword());
             var statement = admin.createStatement()) {
            statement.execute("ALTER DATABASE " + database + " ALLOW_CONNECTIONS " + allowed);
            if (!allowed) {
                statement.execute("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '" + database + "'");
            }
        }
    }
}
