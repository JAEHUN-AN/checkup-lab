-- 모두 지어낸 값이다. 실제 병원·환자와 관계없다.
INSERT INTO hospital SELECT g, '가상검진센터 ' || g || '호점' FROM generate_series(1, 20) g;

INSERT INTO patient SELECT g FROM generate_series(1, 100000) g;

-- 병원 20곳 × 60일 × 하루 16개 시간 = 19,200개, 자리는 각 30명
INSERT INTO slot (hospital_id, starts_at, capacity)
SELECT h, date '2027-01-04' + d + time '08:00' + t * interval '30 minutes', 30
FROM generate_series(1, 20) h, generate_series(0, 59) d, generate_series(0, 15) t
ORDER BY d, t, h;

ANALYZE;
