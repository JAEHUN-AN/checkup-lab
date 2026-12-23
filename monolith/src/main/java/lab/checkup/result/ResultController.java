package lab.checkup.result;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
@ConditionalOnProperty(name = "checkup.pdf.mode", havingValue = "inline", matchIfMissing = true)
class ResultController {

    private final ResultService service;

    ResultController(ResultService service) {
        this.service = service;
    }

    /** v1 은 요청한 스레드가 PDF 를 끝까지 만들어 돌려준다 */
    @GetMapping(path = "/results/{checkupId}/pdf", produces = MediaType.APPLICATION_PDF_VALUE)
    byte[] pdf(@PathVariable long checkupId) {
        return service.pdf(checkupId);
    }
}
