package lab.checkup.booking;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import tools.jackson.databind.json.JsonMapper;

/**
 * 보낼 메시지를 DB 에 먼저 적는다(아웃박스). 예약과 같은 트랜잭션에 적으므로
 * "예약은 저장됐는데 메시지는 못 보냄"이나 그 반대가 생기지 않는다. 실제 전송은 OutboxRelay 가 한다.
 */
@Component
class Outbox {

    private final JdbcClient jdbc;
    private final JsonMapper json;
    private final OutboxRelay relay;

    Outbox(JdbcClient jdbc, JsonMapper json, OutboxRelay relay) {
        this.jdbc = jdbc;
        this.json = json;
        this.relay = relay;
    }

    /** 반드시 트랜잭션 안에서 부른다. 트랜잭션이 취소되면 이 메시지도 함께 사라진다 */
    void add(String routingKey, Object event) {
        jdbc.sql("INSERT INTO outbox (routing_key, payload) VALUES (?, ?)").params(routingKey, json.writeValueAsString(event)).update();
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override
            public void afterCommit() {
                relay.wake();
            }
        });
    }
}
