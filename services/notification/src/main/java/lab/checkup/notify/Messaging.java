package lab.checkup.notify;

import org.springframework.amqp.core.BindingBuilder;
import org.springframework.amqp.core.Declarables;
import org.springframework.amqp.core.DirectExchange;
import org.springframework.amqp.core.Queue;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/** 예약 서비스가 보내는 "예약 확정" 이벤트를 받는 대기열 */
@Configuration(proxyBeanMethods = false)
class Messaging {

    static final String BOOKING_QUEUE = "notify.booking";

    @Bean
    Declarables bookingEvents() {
        DirectExchange exchange = new DirectExchange("checkup");
        Queue queue = new Queue(BOOKING_QUEUE);
        return new Declarables(exchange, queue, BindingBuilder.bind(queue).to(exchange).with("booking.confirmed"));
    }
}
