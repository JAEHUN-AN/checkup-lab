package lab.checkup.result;

import java.time.LocalDate;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import lab.checkup.result.ResultSheet.Group;
import lab.checkup.result.ResultSheet.Item;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

@Service
public class ResultService {

    private static final int YEARS = 4;

    private record Header(long patientId, String name, LocalDate birthDate, String sex, String hospital, LocalDate checkedOn) {
    }

    private record Visit(long id, LocalDate checkedOn) {
    }

    private record Row(long checkupId, String grp, String code, String name, String unit, double low, double high,
                       boolean chart, Double val) {
    }

    private final JdbcClient jdbc;
    private final ResultPdfRenderer renderer;

    ResultService(JdbcClient jdbc, ResultPdfRenderer renderer) {
        this.jdbc = jdbc;
        this.renderer = renderer;
    }

    public byte[] pdf(long checkupId) {
        return renderer.render(sheet(checkupId));
    }

    ResultSheet sheet(long checkupId) {
        Header header = jdbc.sql("""
                        SELECT p.id AS patient_id, p.name, p.birth_date, p.sex, h.name AS hospital, c.checked_on
                        FROM checkup c JOIN patient p ON p.id = c.patient_id JOIN hospital h ON h.id = c.hospital_id
                        WHERE c.id = ?""")
                .param(checkupId).query(Header.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "검진 결과를 찾을 수 없습니다"));

        List<Visit> visits = jdbc.sql("""
                        SELECT id, checked_on FROM checkup WHERE patient_id = ? AND checked_on <= ?
                        ORDER BY checked_on DESC LIMIT ?""")
                .params(header.patientId(), header.checkedOn(), YEARS).query(Visit.class).list().reversed();

        List<Row> rows = jdbc.sql("""
                        SELECT v.checkup_id, i.grp, i.code, i.name, i.unit, i.low, i.high, i.chart, v.val
                        FROM checkup_value v JOIN check_item i ON i.code = v.item_code
                        WHERE v.checkup_id IN (:ids) ORDER BY i.ord""")
                .param("ids", visits.stream().map(Visit::id).toList()).query(Row.class).list();

        return new ResultSheet(header.name(), header.birthDate(), header.sex().equals("M") ? "남" : "여", header.hospital(),
                header.checkedOn(), visits.stream().map(v -> v.checkedOn().getYear()).toList(), groups(rows, visits));
    }

    private static List<Group> groups(List<Row> rows, List<Visit> visits) {
        Map<String, List<Row>> byItem = new LinkedHashMap<>();
        rows.forEach(r -> byItem.computeIfAbsent(r.code(), k -> new ArrayList<>()).add(r));

        Map<String, List<Item>> byGroup = new LinkedHashMap<>();
        byItem.values().forEach(itemRows -> {
            Row first = itemRows.getFirst();
            List<Double> values = new ArrayList<>();
            for (Visit visit : visits) {
                values.add(itemRows.stream().filter(r -> r.checkupId() == visit.id()).map(Row::val).findFirst().orElse(null));
            }
            byGroup.computeIfAbsent(first.grp(), k -> new ArrayList<>())
                    .add(new Item(first.name(), first.unit(), first.low(), first.high(), first.chart(), values));
        });
        return byGroup.entrySet().stream().map(e -> new Group(e.getKey(), e.getValue())).toList();
    }
}
