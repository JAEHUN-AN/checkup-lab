package lab.checkup.result;

import org.springframework.amqp.core.BindingBuilder;
import org.springframework.amqp.core.Declarables;
import org.springframework.amqp.core.DirectExchange;
import org.springframework.amqp.core.Queue;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/** 접수 쪽이 보내고 작업자 쪽이 받는 PDF 작업 대기열 */
@Configuration(proxyBeanMethods = false)
class Messaging {

    static final String EXCHANGE = "checkup";
    static final String PDF_REQUESTED = "pdf.requested";
    static final String PDF_JOBS = "pdf.jobs";

    @Bean
    Declarables pdfJobs() {
        DirectExchange exchange = new DirectExchange(EXCHANGE);
        Queue queue = new Queue(PDF_JOBS);      // 브로커가 재시작해도 남는 대기열
        return new Declarables(exchange, queue, BindingBuilder.bind(queue).to(exchange).with(PDF_REQUESTED));
    }
}
