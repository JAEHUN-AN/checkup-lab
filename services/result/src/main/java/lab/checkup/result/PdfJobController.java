package lab.checkup.result;

import java.net.URI;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

/** 접수(202) → 상태 확인 → 파일 받기. 만드는 일은 작업자 쪽이 한다 */
@RestController
@ConditionalOnProperty(name = "checkup.api.enabled", havingValue = "true", matchIfMissing = true)
class PdfJobController {

    private final PdfJobService service;

    PdfJobController(PdfJobService service) {
        this.service = service;
    }

    @PostMapping("/results/{checkupId}/pdf-jobs")
    ResponseEntity<PdfJobService.Job> submit(@PathVariable long checkupId) {
        PdfJobService.Job job = service.submit(checkupId);
        return ResponseEntity.accepted().location(URI.create("/pdf-jobs/" + job.id())).body(job);
    }

    @GetMapping("/pdf-jobs/{id}")
    PdfJobService.Job job(@PathVariable long id) {
        return service.job(id);
    }

    /** 준비되기 전에는 409 */
    @GetMapping(path = "/pdf-jobs/{id}/file", produces = MediaType.APPLICATION_PDF_VALUE)
    byte[] file(@PathVariable long id) {
        return service.file(id);
    }
}
