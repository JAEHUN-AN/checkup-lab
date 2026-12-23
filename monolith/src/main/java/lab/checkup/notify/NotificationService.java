package lab.checkup.notify;

import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;

/** 실제 문자는 보내지 않고 보낸 기록만 남긴다. v1 은 예약과 같은 트랜잭션에서 처리한다 */
@Service
public class NotificationService {

    private static final DateTimeFormatter FORMAT = DateTimeFormatter.ofPattern("M월 d일 HH:mm");

    private final JdbcClient jdbc;

    NotificationService(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public void bookingConfirmed(long bookingId, String hospital, LocalDateTime startsAt) {
        jdbc.sql("INSERT INTO notification (booking_id, message) VALUES (?, ?)")
                .params(bookingId, "%s %s 검진 예약이 확정되었습니다.".formatted(hospital, startsAt.format(FORMAT)))
                .update();
    }
}
