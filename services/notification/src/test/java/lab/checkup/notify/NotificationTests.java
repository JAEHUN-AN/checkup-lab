package lab.checkup.notify;

import java.time.Duration;
import java.util.function.BooleanSupplier;

import lab.checkup.TestcontainersConfiguration;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.amqp.core.AmqpAdmin;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Import;
import org.springframework.jdbc.core.simple.JdbcClient;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest
@Import(TestcontainersConfiguration.class)
class NotificationTests {

    @Autowired
    JdbcClient jdbc;
    @Autowired
    RabbitTemplate rabbit;
    @Autowired
    AmqpAdmin broker;

    @BeforeEach
    void clean() throws InterruptedException {
        await(this::queueIsEmpty);
        jdbc.sql("TRUNCATE notification").update();
    }

    @Test
    void 같은_이벤트가_두_번_와도_알림은_한_번만_남는다() throws Exception {
        String event = "{\"bookingId\":7,\"patientId\":3,\"hospital\":\"시험센터\",\"startsAt\":\"2027-01-04T08:00\"}";

        send(event);
        send(event);

        await(() -> count() == 1);
        await(this::queueIsEmpty);
        Thread.sleep(300);
        assertThat(count()).isEqualTo(1);
        assertThat(jdbc.sql("SELECT message FROM notification WHERE booking_id = 7").query(String.class).single())
                .isEqualTo("시험센터 1월 4일 08:00 검진 예약이 확정되었습니다.");
    }

    @Test
    void 읽을_수_없는_메시지는_버리고_다음_메시지를_처리한다() throws Exception {
        send("깨진 메시지");
        send("{\"bookingId\":8,\"patientId\":3,\"hospital\":\"시험센터\",\"startsAt\":\"2027-01-04T08:30\"}");

        await(() -> count() == 1);
        await(this::queueIsEmpty);
    }

    private void send(String payload) {
        rabbit.convertAndSend("checkup", "booking.confirmed", payload);
    }

    private boolean queueIsEmpty() {
        var info = broker.getQueueInfo(Messaging.BOOKING_QUEUE);
        return info == null || info.getMessageCount() == 0;
    }

    private long count() {
        return jdbc.sql("SELECT count(*) FROM notification").query(Long.class).single();
    }

    private static void await(BooleanSupplier done) throws InterruptedException {
        for (long end = System.nanoTime() + Duration.ofSeconds(30).toNanos(); !done.getAsBoolean(); Thread.sleep(50)) {
            assertThat(System.nanoTime()).as("30초 안에 끝나지 않았다").isLessThan(end);
        }
    }
}
