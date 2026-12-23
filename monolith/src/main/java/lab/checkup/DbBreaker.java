package lab.checkup;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

import com.zaxxer.hikari.HikariDataSource;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.dao.RecoverableDataAccessException;
import org.springframework.dao.TransientDataAccessResourceException;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Component;
import org.springframework.transaction.TransactionException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * DB 에 연결할 수 없는 동안에는 요청을 기다리게 하지 않고 바로 503 으로 돌려보낸다.
 * 기다리게 두면 요청이 줄을 서고, DB 가 돌아왔을 때 사용자가 이미 포기한 것까지 처리된다.
 * 6단계 시험에서 20초 끊긴 사이 실패로 안내된 예약 688건이 뒤늦게 저장됐다(PLAN 12.3).
 * v1 은 무너지는 모습을 처음 잰 그대로 다시 볼 수 있게 넣지 않는다.
 */
@Component
@ConditionalOnProperty(name = "checkup.pdf.mode", havingValue = "queue")
class DbBreaker extends OncePerRequestFilter {

    private static final Logger log = LoggerFactory.getLogger(DbBreaker.class);
    private static final String MESSAGE = "지금은 처리할 수 없습니다. 잠시 뒤 다시 시도해 주세요";

    /** 문을 닫고 이만큼 지나면 요청 하나만 들여보내 DB 가 돌아왔는지 본다 */
    private static final long RETRY_NANOS = TimeUnit.SECONDS.toNanos(1);
    /** 보러 간 요청이 이 시간 안에 끝나지 않으면 다음 요청이 다시 보러 간다 */
    private static final long PROBE_NANOS = TimeUnit.SECONDS.toNanos(5);
    private static final long OPEN = 0;

    private final HikariDataSource pool;
    private final AtomicLong nextTry = new AtomicLong(OPEN);      // OPEN 이면 모두 들여보낸다. 아니면 다음에 확인할 시각이다

    DbBreaker(HikariDataSource pool) {
        this.pool = pool;
    }

    /** 연결이 하나도 남지 않았을 때만 문을 닫는다. 연결은 있는데 모두 바쁜 것은 DB 가 끊긴 것이 아니다 */
    private void failed() {
        if (pool.getHikariPoolMXBean().getTotalConnections() == 0 && nextTry.getAndSet(System.nanoTime() + RETRY_NANOS) == OPEN) {
            log.warn("DB 에 연결할 수 없습니다. 돌아올 때까지 요청에 바로 503 으로 답합니다");
        }
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain) throws ServletException, IOException {
        long at = nextTry.get();
        if (at == OPEN) {
            chain.doFilter(request, response);
        } else if (System.nanoTime() - at >= 0 && nextTry.compareAndSet(at, System.nanoTime() + PROBE_NANOS)) {
            chain.doFilter(request, response);
            if (response.getStatus() < 500) {
                nextTry.set(OPEN);
                log.info("DB 가 돌아왔습니다. 요청을 다시 받습니다");
            }
        } else {
            response.setStatus(HttpStatus.SERVICE_UNAVAILABLE.value());
            response.setHeader(HttpHeaders.RETRY_AFTER, "1");
            response.setContentType(MediaType.APPLICATION_PROBLEM_JSON_VALUE);
            response.setCharacterEncoding(StandardCharsets.UTF_8.name());
            response.getWriter().write("{\"status\":503,\"detail\":\"" + MESSAGE + "\"}");
        }
    }

    /** 처리하다 DB 때문에 실패한 요청. 커밋 도중에 끊겼다면 저장됐는지 알 수 없으므로 성공으로 답하지 않는다 */
    @RestControllerAdvice
    @ConditionalOnProperty(name = "checkup.pdf.mode", havingValue = "queue")
    static class Trouble {

        private final DbBreaker breaker;

        Trouble(DbBreaker breaker) {
            this.breaker = breaker;
        }

        @ExceptionHandler({TransactionException.class, DataAccessResourceFailureException.class, RecoverableDataAccessException.class,
                TransientDataAccessResourceException.class})
        ResponseEntity<ProblemDetail> unavailable(Exception trouble) {
            breaker.failed();
            log.debug("DB 오류로 처리하지 못했습니다", trouble);
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).header(HttpHeaders.RETRY_AFTER, "1")
                    .body(ProblemDetail.forStatusAndDetail(HttpStatus.SERVICE_UNAVAILABLE, MESSAGE));
        }
    }
}
