package lab.checkup.notify;

import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.amqp.rabbit.annotation.RabbitListener;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.json.JsonMapper;

/** 실제 문자는 보내지 않고 보낸 기록만 남긴다. 같은 이벤트가 두 번 와도 기록은 한 번만 남는다 */
@Component
class NotificationListener {

    private static final Logger log = LoggerFactory.getLogger(NotificationListener.class);
    private static final DateTimeFormatter FORMAT = DateTimeFormatter.ofPattern("M월 d일 HH:mm");

    /** 예약 서비스와 맺은 약속. 예약 DB 를 읽지 못하므로 필요한 내용은 모두 여기 담겨 온다 */
    record BookingConfirmed(long bookingId, long patientId, String hospital, String startsAt) {
    }

    private final JdbcClient jdbc;
    private final JsonMapper json;

    NotificationListener(JdbcClient jdbc, JsonMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    @RabbitListener(queues = Messaging.BOOKING_QUEUE, concurrency = "2")
    void bookingConfirmed(String payload) throws InterruptedException {
        BookingConfirmed event;
        try {
            event = json.readValue(payload, BookingConfirmed.class);
        } catch (JacksonException unreadable) {      // 몇 번을 다시 받아도 읽지 못한다. 버리고 기록만 남긴다
            log.error("읽을 수 없는 메시지를 버립니다: {}", payload, unreadable);
            return;
        }
        String message = "%s %s 검진 예약이 확정되었습니다.".formatted(event.hospital(), LocalDateTime.parse(event.startsAt()).format(FORMAT));
        try {
            jdbc.sql("INSERT INTO notification (booking_id, message) VALUES (?, ?) ON CONFLICT (booking_id) DO NOTHING")
                    .params(event.bookingId(), message).update();
        } catch (DataAccessException dbTrouble) {      // DB 가 끊겼다. 잠시 쉬고 메시지를 대기열로 돌려보낸다
            log.warn("알림을 기록하지 못해 대기열로 돌려보냅니다: {}", dbTrouble.toString());
            Thread.sleep(1_000);
            throw dbTrouble;
        }
    }
}
