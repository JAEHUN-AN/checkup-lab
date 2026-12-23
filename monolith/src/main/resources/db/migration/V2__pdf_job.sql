-- v2: 결과지 PDF 를 요청한 스레드가 만들지 않는다. 작업으로 접수하고 작업자가 만든다
CREATE TABLE pdf_job (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    checkup_id   bigint NOT NULL REFERENCES checkup,
    status       text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'RUNNING', 'DONE', 'FAILED')),
    attempts     int NOT NULL DEFAULT 0,
    requested_at timestamptz NOT NULL DEFAULT now(),
    started_at   timestamptz,
    finished_at  timestamptz,
    error        text,
    file         bytea
);
ALTER TABLE pdf_job ALTER COLUMN file SET STORAGE EXTERNAL;    -- PDF 는 이미 압축돼 있어 다시 압축하지 않는다
-- 끝나지 않은 작업만 담는 작은 색인. 작업자가 다음 작업을 고를 때 쓴다
CREATE INDEX pdf_job_open_ix ON pdf_job (id) WHERE status IN ('QUEUED', 'RUNNING');
