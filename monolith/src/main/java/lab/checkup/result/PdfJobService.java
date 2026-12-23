package lab.checkup.result;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

/** v2 의 PDF 접수 창구. 요청 스레드는 접수와 조회만 하고(짧다), 만드는 일은 PdfWorkers 가 한다 */
@Service
@ConditionalOnProperty(name = "checkup.pdf.mode", havingValue = "queue")
public class PdfJobService {

    public record Job(long id, String status) {
    }

    private record Stored(String status, byte[] file) {
    }

    private final JdbcClient jdbc;
    private final PdfWorkers workers;

    PdfJobService(JdbcClient jdbc, PdfWorkers workers) {
        this.jdbc = jdbc;
        this.workers = workers;
    }

    /** 접수한 작업은 DB 에 남으므로 프로세스가 죽어도 잃지 않는다 */
    public Job submit(long checkupId) {
        long id = jdbc.sql("INSERT INTO pdf_job (checkup_id) SELECT id FROM checkup WHERE id = ? RETURNING id")
                .param(checkupId).query(Long.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "검진 결과를 찾을 수 없습니다"));
        workers.wake();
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
