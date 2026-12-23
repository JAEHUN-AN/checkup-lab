package lab.checkup.result;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

/**
 * 결과지 서비스. 같은 프로그램을 역할만 달리해 두 가지로 띄운다.
 * 접수 쪽(checkup.api.enabled)은 PDF 요청을 받고, 작업자 쪽(checkup.worker.enabled)은 대기열에서 꺼내 만든다.
 */
@SpringBootApplication
public class ResultApplication {

    public static void main(String[] args) {
        SpringApplication.run(ResultApplication.class, args);
    }
}
