package lab.checkup.result;

import java.nio.file.Files;
import java.nio.file.Path;

import lab.checkup.TestcontainersConfiguration;
import org.apache.pdfbox.Loader;
import org.apache.pdfbox.text.PDFTextStripper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Import;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.web.server.ResponseStatusException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@SpringBootTest
@Import(TestcontainersConfiguration.class)
class ResultPdfTests {

    @Autowired
    ResultService service;
    @Autowired
    JdbcClient jdbc;

    @Test
    void 네_해치_결과와_그래프가_한글로_들어간다() throws Exception {
        jdbc.sql("TRUNCATE hospital, patient CASCADE").update();
        jdbc.sql("INSERT INTO hospital VALUES (1, '시험센터')").update();
        jdbc.sql("INSERT INTO patient VALUES (1, '홍길동', '1980-01-01', 'M')").update();
        jdbc.sql("INSERT INTO checkup (id, patient_id, hospital_id, checked_on) SELECT 2027 - y, 1, 1, make_date(y, 11, 2) FROM generate_series(2022, 2026) y").update();
        jdbc.sql("INSERT INTO checkup_value SELECT c.id, i.code, i.high + 1 FROM checkup c CROSS JOIN check_item i").update();

        byte[] pdf = service.pdf(1);

        Files.write(Path.of("build", "sample-result.pdf"), pdf);
        try (var document = Loader.loadPDF(pdf)) {
            assertThat(document.getNumberOfPages()).isBetween(4, 8);
            String text = new PDFTextStripper().getText(document);
            assertThat(text).contains("홍길동", "2023년", "2026년", "중성지방", "주요 항목 추이").doesNotContain("2022년").doesNotContain("#");   // # = 글꼴에 없는 글자
        }
    }

    @Test
    void 없는_결과는_찾을_수_없음() {
        assertThatThrownBy(() -> service.pdf(-1)).isInstanceOf(ResponseStatusException.class).hasMessageContaining("404");
    }
}
