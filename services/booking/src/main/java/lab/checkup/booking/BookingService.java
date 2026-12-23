package lab.checkup.booking;

import java.time.LocalDate;
import java.time.LocalDateTime;
import java.util.List;

import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
public class BookingService {

    public record Slot(long id, LocalDateTime startsAt, int capacity, int booked) {
    }

    public record Booking(long id, long slotId, long patientId) {
    }

    private record SlotInfo(String hospital, LocalDateTime startsAt) {
    }

    /** 알림 서비스로 보내는 이벤트. 받는 쪽은 예약 DB 를 읽지 못하므로 알림에 필요한 내용을 다 담는다 */
    record BookingConfirmed(long bookingId, long patientId, String hospital, String startsAt) {
    }

    private final JdbcClient jdbc;
    private final Outbox outbox;

    BookingService(JdbcClient jdbc, Outbox outbox) {
        this.jdbc = jdbc;
        this.outbox = outbox;
    }

    public List<Slot> slots(long hospitalId, LocalDate date) {
        return jdbc.sql("""
                        SELECT id, starts_at, capacity, booked FROM slot
                        WHERE hospital_id = ? AND starts_at >= ? AND starts_at < ? ORDER BY starts_at""")
                .params(hospitalId, date.atStartOfDay(), date.plusDays(1).atStartOfDay())
                .query(Slot.class).list();
    }

    /** 정원을 넘기지 않는다. 자리 행 잠금을 짧게 잡으려고 정원 확인과 증가를 마지막에 한 문장으로 한다 */
    @Transactional
    public Booking book(long slotId, long patientId) {
        SlotInfo slot = jdbc.sql("""
                        SELECT h.name AS hospital, s.starts_at FROM slot s JOIN hospital h ON h.id = s.hospital_id
                        WHERE s.id = ? AND EXISTS (SELECT 1 FROM patient p WHERE p.id = ?)""")
                .params(slotId, patientId).query(SlotInfo.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "자리 또는 환자를 찾을 수 없습니다"));

        long id = jdbc.sql("""
                        INSERT INTO booking (slot_id, patient_id) VALUES (?, ?)
                        ON CONFLICT (slot_id, patient_id) WHERE status = 'BOOKED' DO NOTHING RETURNING id""")
                .params(slotId, patientId).query(Long.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.CONFLICT, "이미 예약한 자리입니다"));

        outbox.add(Messaging.BOOKING_CONFIRMED, new BookingConfirmed(id, patientId, slot.hospital(), slot.startsAt().toString()));

        int taken = jdbc.sql("UPDATE slot SET booked = booked + 1 WHERE id = ? AND booked < capacity").param(slotId).update();
        if (taken == 0) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "남은 자리가 없습니다");   // 위의 예약과 보낼 메시지도 함께 취소된다
        }
        return new Booking(id, slotId, patientId);
    }

    /** 두 번 불러도 자리는 한 번만 돌아온다 */
    @Transactional
    public void cancel(long bookingId) {
        long slotId = jdbc.sql("UPDATE booking SET status = 'CANCELLED' WHERE id = ? AND status = 'BOOKED' RETURNING slot_id")
                .param(bookingId).query(Long.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "취소할 예약이 없습니다"));
        jdbc.sql("UPDATE slot SET booked = booked - 1 WHERE id = ?").param(slotId).update();
    }
}
