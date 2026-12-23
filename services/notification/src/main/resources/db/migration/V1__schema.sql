-- 알림 서비스의 DB. booking_id 는 예약 서비스의 번호를 값으로만 갖고 있다(다른 DB 라 참조 제약을 걸 수 없다)
CREATE TABLE notification (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    booking_id bigint NOT NULL UNIQUE,      -- 같은 예약의 알림은 한 번만 남는다
    message    text NOT NULL,
    sent_at    timestamptz NOT NULL DEFAULT now()
);
