-- 모두 지어낸 값이다. 실제 병원·환자와 관계없다.
SELECT setseed(0.42);

INSERT INTO hospital SELECT g, '가상검진센터 ' || g || '호점' FROM generate_series(1, 20) g;

INSERT INTO patient
SELECT g, '가상환자' || g, date '1950-01-01' + (random() * 18000)::int, CASE WHEN g % 2 = 0 THEN 'F' ELSE 'M' END
FROM generate_series(1, 100000) g;

-- 병원 20곳 × 60일 × 하루 16개 시간 = 19,200개, 자리는 각 30명
INSERT INTO slot (hospital_id, starts_at, capacity)
SELECT h, date '2027-01-04' + d + time '08:00' + t * interval '30 minutes', 30
FROM generate_series(1, 20) h, generate_series(0, 59) d, generate_series(0, 15) t
ORDER BY d, t, h;

-- 환자 5,000명의 4년치. id 1~5000 이 가장 최근 검진이라 부하 시험은 이 번호를 쓴다
INSERT INTO checkup (id, patient_id, hospital_id, checked_on)
SELECT y * 5000 + p, p, p % 20 + 1, date '2026-11-02' - y * 365 + p % 28
FROM generate_series(0, 3) y, generate_series(1, 5000) p;

-- 정상 범위를 조금 벗어난 값도 섞는다
INSERT INTO checkup_value
SELECT c.id, i.code, round((i.low + (i.high - i.low) * (random() * 1.3 - 0.1))::numeric, 1)
FROM checkup c CROSS JOIN check_item i;
UPDATE checkup_value SET val = 0 WHERE val < 0;

SELECT setval(pg_get_serial_sequence('checkup', 'id'), 20000);
ANALYZE;
