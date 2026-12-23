package lab.checkup.booking;

import org.springframework.amqp.core.BindingBuilder;
import org.springframework.amqp.core.Declarables;
import org.springframework.amqp.core.DirectExchange;
import org.springframework.amqp.core.Queue;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/** 이 서비스가 메시지를 보내는 곳. 받는 서비스가 아직 뜨지 않았어도 메시지가 쌓이도록 대기열까지 여기서 만든다 */
@Configuration(proxyBeanMethods = false)
class Messaging {

    static final String EXCHANGE = "checkup";
    static final String BOOKING_CONFIRMED = "booking.confirmed";

    @Bean
    Declarables bookingEvents() {
        DirectExchange exchange = new DirectExchange(EXCHANGE);
        Queue queue = new Queue("notify.booking");      // 브로커가 재시작해도 남는 대기열
        return new Declarables(exchange, queue, BindingBuilder.bind(queue).to(exchange).with(BOOKING_CONFIRMED));
    }
}
