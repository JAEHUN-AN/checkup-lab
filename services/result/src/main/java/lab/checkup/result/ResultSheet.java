package lab.checkup.result;

import java.time.LocalDate;
import java.util.List;

/** 결과지 한 부에 들어가는 내용. values 는 오래된 해부터이고 그해 값이 없으면 null */
public record ResultSheet(String patientName, LocalDate birthDate, String sex, String hospital, LocalDate checkedOn,
                          List<Integer> years, List<Group> groups) {

    public record Group(String name, List<Item> items) {
    }

    public record Item(String name, String unit, double low, double high, boolean chart, List<Double> values) {

        public Double latest() {
            return values.getLast();
        }

        public String judgement() {
            if (latest() == null) {
                return "미검사";
            }
            return latest() < low ? "낮음" : latest() > high ? "높음" : "정상";
        }

        public String chartSvg() {
            return TrendChart.svg(this);
        }
    }

    public List<Item> allItems() {
        return groups.stream().flatMap(g -> g.items().stream()).toList();
    }

    public List<Item> abnormalItems() {
        return allItems().stream().filter(i -> i.latest() != null && !i.judgement().equals("정상")).toList();
    }

    public List<Item> chartItems() {
        return allItems().stream().filter(Item::chart).toList();
    }
}
