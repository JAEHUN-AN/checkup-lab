package lab.checkup.booking;

import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;
import java.util.stream.LongStream;

import lab.checkup.TestcontainersConfiguration;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.web.server.ResponseStatusException;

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

    @Autowired
    BookingService service;
    @Autowired
    JdbcClient jdbc;
    @Autowired
    MockMvc mvc;

    @BeforeEach
    void data() {
        jdbc.sql("TRUNCATE hospital, patient CASCADE").update();
        jdbc.sql("INSERT INTO hospital VALUES (1, '시험센터')").update();
        jdbc.sql("INSERT INTO patient SELECT g, '환자' || g, '1980-01-01', 'M' FROM generate_series(1, 200) g").update();
        jdbc.sql("INSERT INTO slot (id, hospital_id, starts_at, capacity) VALUES (1, 1, '2027-01-04 08:00', 10)").update();
    }

    @Test
    void 동시에_200명이_몰려도_정원_10명만_예약된다() throws Exception {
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
        assertThat(count("SELECT count(*) FROM notification")).isEqualTo(10);   // 실패한 예약의 알림은 남지 않는다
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
}
