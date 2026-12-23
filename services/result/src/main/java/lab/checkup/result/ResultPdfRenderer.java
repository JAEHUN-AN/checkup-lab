package lab.checkup.result;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.util.Locale;

import com.openhtmltopdf.extend.impl.FSDefaultCacheStore;
import com.openhtmltopdf.outputdevice.helper.BaseRendererBuilder.FontStyle;
import com.openhtmltopdf.pdfboxout.PdfRendererBuilder;
import com.openhtmltopdf.svgsupport.BatikSVGDrawer;
import org.springframework.core.io.ClassPathResource;
import org.springframework.stereotype.Component;
import org.thymeleaf.ITemplateEngine;
import org.thymeleaf.context.Context;

/** HTML 서식을 채워 PDF 로 바꾼다. 글꼴 파일과 글꼴 치수는 한 번만 읽어 다시 쓴다 (일부러 느리게 만들지 않는다) */
@Component
class ResultPdfRenderer {

    private final ITemplateEngine templates;
    private final byte[] regular = font("NanumGothic-Regular.ttf");
    private final byte[] bold = font("NanumGothic-Bold.ttf");
    private final FSDefaultCacheStore fontMetrics = new FSDefaultCacheStore();

    ResultPdfRenderer(ITemplateEngine templates) {
        this.templates = templates;
    }

    byte[] render(ResultSheet sheet) {
        Context context = new Context(Locale.KOREA);
        context.setVariable("sheet", sheet);
        String html = templates.process("result-sheet", context);

        try (ByteArrayOutputStream out = new ByteArrayOutputStream(256 * 1024); BatikSVGDrawer svg = new BatikSVGDrawer()) {
            PdfRendererBuilder builder = new PdfRendererBuilder();
            builder.useFastMode();
            builder.useCacheStore(PdfRendererBuilder.CacheStore.PDF_FONT_METRICS, fontMetrics);
            builder.useFont(() -> new ByteArrayInputStream(regular), "Nanum", 400, FontStyle.NORMAL, true);
            builder.useFont(() -> new ByteArrayInputStream(bold), "Nanum", 700, FontStyle.NORMAL, true);
            builder.useSVGDrawer(svg);
            builder.withHtmlContent(html, null);
            builder.toStream(out);
            builder.run();
            return out.toByteArray();
        } catch (IOException e) {
            throw new UncheckedIOException("결과지 PDF 를 만들지 못했습니다", e);
        }
    }

    private static byte[] font(String name) {
        try {
            return new ClassPathResource("fonts/" + name).getContentAsByteArray();
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }
}
