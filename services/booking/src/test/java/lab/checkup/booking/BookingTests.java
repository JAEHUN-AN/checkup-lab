package lab.checkup.booking;

import java.time.Duration;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;
import java.util.function.BooleanSupplier;
import java.util.stream.LongStream;

import lab.checkup.TestcontainersConfiguration;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.amqp.core.AmqpAdmin;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.json.JsonMapper;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest
@AutoConfigureMockMvc
@Import(TestcontainersConfiguration.class)
class BookingTests {

    private static final String QUEUE = "notify.booking";

    @Autowired
    BookingService service;
    @Autowired
    JdbcClient jdbc;
    @Autowired
    MockMvc mvc;
    @Autowired
    RabbitTemplate rabbit;
    @Autowired
    AmqpAdmin broker;
    @Autowired
    JsonMapper json;

    @BeforeEach
    void data() {
        jdbc.sql("TRUNCATE hospital, patient, outbox CASCADE").update();
        jdbc.sql("INSERT INTO hospital VALUES (1, '시험센터')").update();
        jdbc.sql("INSERT INTO patient SELECT g FROM generate_series(1, 200) g").update();
        jdbc.sql("INSERT INTO slot (id, hospital_id, starts_at, capacity) VALUES (1, 1, '2027-01-04 08:00', 10)").update();
        broker.purgeQueue(QUEUE, false);
    }

    @AfterEach
    void allSent() throws InterruptedException {      // 다음 테스트로 메시지가 넘어가지 않게 한다
        await(() -> count("SELECT count(*) FROM outbox WHERE sent_at IS NULL") == 0);
    }

    @Test
    void 동시에_200명이_몰려도_정원_10명만_예약되고_그_10건만_알림으로_나간다() throws Exception {
        List<Callable<Boolean>> tries = LongStream.rangeClosed(1, 200).<Callable<Boolean>>mapToObj(p -> () -> {
            try {
                service.book(1, p);
                return true;
            } catch (ResponseStatusException full) {
                return false;
            }
        }).toList();

        long success = 0;
        try (var pool = Executors.newFixedThreadPool(32)) {
            for (var f : pool.invokeAll(tries)) {
                success += f.get() ? 1 : 0;
            }
        }

        assertThat(success).isEqualTo(10);
        assertThat(count("SELECT booked FROM slot WHERE id = 1")).isEqualTo(10);
        assertThat(count("SELECT count(*) FROM booking")).isEqualTo(10);
        assertThat(count("SELECT count(*) FROM outbox")).isEqualTo(10);      // 실패한 예약의 메시지는 남지 않는다

        Set<Long> notified = new HashSet<>();
        for (int i = 0; i < 10; i++) {
            Object payload = rabbit.receiveAndConvert(QUEUE, 10_000);
            assertThat(payload).as("%d번째 메시지", i + 1).isNotNull();
            notified.add(json.readValue((String) payload, BookingService.BookingConfirmed.class).bookingId());
        }
        assertThat(notified).containsExactlyInAnyOrderElementsOf(jdbc.sql("SELECT id FROM booking").query(Long.class).list());
        assertThat(rabbit.receiveAndConvert(QUEUE, 300)).isNull();
    }

    @Test
    void 취소하면_자리가_한_번만_돌아오고_다시_예약할_수_있다() {
        long id = service.book(1, 1).id();
        service.cancel(id);
        assertThatThrownBy(() -> service.cancel(id)).isInstanceOf(ResponseStatusException.class);
        assertThat(count("SELECT booked FROM slot WHERE id = 1")).isZero();

        service.book(1, 1);
        assertThat(count("SELECT booked FROM slot WHERE id = 1")).isEqualTo(1);
    }

    @Test
    void 응답_코드() throws Exception {
        book("{\"slotId\":1,\"patientId\":1}", 201);
        book("{\"slotId\":1,\"patientId\":1}", 409);
        book("{\"slotId\":999,\"patientId\":1}", 404);
        book("{\"slotId\":1}", 400);
        mvc.perform(get("/hospitals/1/slots?date=2027-01-04")).andExpect(status().isOk())
                .andExpect(jsonPath("$[0].booked").value(1)).andExpect(jsonPath("$[0].capacity").value(10));
    }

    private void book(String body, int expected) throws Exception {
        mvc.perform(post("/bookings").contentType(MediaType.APPLICATION_JSON).content(body)).andExpect(status().is(expected));
    }

    private long count(String sql) {
        return jdbc.sql(sql).query(Long.class).single();
    }

    private static void await(BooleanSupplier done) throws InterruptedException {
        for (long end = System.nanoTime() + Duration.ofSeconds(30).toNanos(); !done.getAsBoolean(); Thread.sleep(50)) {
            assertThat(System.nanoTime()).as("30초 안에 끝나지 않았다").isLessThan(end);
        }
    }
}
