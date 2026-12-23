package lab.checkup.result;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

/** PDF 접수 창구. 접수한 작업은 DB 에 남고, PdfJobRelay 가 대기열로 넘긴다 */
@Service
@ConditionalOnProperty(name = "checkup.api.enabled", havingValue = "true", matchIfMissing = true)
public class PdfJobService {

    public record Job(long id, String status) {
    }

    private record Stored(String status, byte[] file) {
    }

    private final JdbcClient jdbc;
    private final PdfJobRelay relay;

    PdfJobService(JdbcClient jdbc, PdfJobRelay relay) {
        this.jdbc = jdbc;
        this.relay = relay;
    }

    /** 작업 한 줄이 곧 "대기열로 보낼 메시지"다(published_at 이 비어 있는 동안). 그래서 접수와 전송 예약이 한 번에 끝난다 */
    public Job submit(long checkupId) {
        long id = jdbc.sql("INSERT INTO pdf_job (checkup_id) SELECT id FROM checkup WHERE id = ? RETURNING id")
                .param(checkupId).query(Long.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "검진 결과를 찾을 수 없습니다"));
        relay.wake();
        return new Job(id, "QUEUED");
    }

    public Job job(long id) {
        return jdbc.sql("SELECT id, status FROM pdf_job WHERE id = ?").param(id).query(Job.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "접수한 작업이 없습니다"));
    }

    public byte[] file(long id) {
        Stored stored = jdbc.sql("SELECT status, file FROM pdf_job WHERE id = ?").param(id).query(Stored.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "접수한 작업이 없습니다"));
        if (!stored.status().equals("DONE")) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "아직 준비되지 않았습니다 (" + stored.status() + ")");
        }
        return stored.file();
    }
}
