# DB 하나로 잴 때 쓴 PostgreSQL 16 에 Patroni 만 얹는다 (2026-12-23 에 설치된 것은 Patroni 5.0.0)
FROM postgres:16
RUN apt-get update \
 && apt-get install -y --no-install-recommends patroni python3-etcd \
 && rm -rf /var/lib/apt/lists/*
COPY patroni.yml /etc/patroni.yml
USER postgres
ENTRYPOINT ["patroni", "/etc/patroni.yml"]
