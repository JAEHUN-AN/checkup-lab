# jar 는 먼저 services 폴더에서 ./gradlew bootJar 로 만든다
FROM eclipse-temurin:21-jre
RUN useradd --system --uid 10001 app
WORKDIR /app
COPY build/libs/app.jar app.jar
USER app
ENTRYPOINT ["java", "-jar", "app.jar"]
