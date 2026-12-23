package lab.checkup.result;

import java.util.Locale;

/** 정상 범위를 띠로 깔고 해마다의 값을 잇는 꺾은선. 숫자만 넣으므로 따로 이스케이프하지 않는다 */
final class TrendChart {

    private static final int WIDTH = 320;
    private static final int HEIGHT = 110;
    private static final int PAD = 18;

    private TrendChart() {
    }

    static String svg(ResultSheet.Item item) {
        double min = item.low();
        double max = item.high();
        for (Double v : item.values()) {
            if (v != null) {
                min = Math.min(min, v);
                max = Math.max(max, v);
            }
        }
        double margin = (max - min) * 0.15;
        double bottom = min - margin;
        double scale = (HEIGHT - 2 * PAD) / (max + margin - bottom);

        StringBuilder svg = new StringBuilder();
        svg.append("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"%d\" height=\"%d\" viewBox=\"0 0 %d %d\">"
                .formatted(WIDTH, HEIGHT, WIDTH, HEIGHT));
        svg.append(f("<rect x=\"%d\" y=\"%.1f\" width=\"%d\" height=\"%.1f\" fill=\"#e3f1e6\"/>",
                PAD, y(item.high(), bottom, scale), WIDTH - 2 * PAD, (item.high() - item.low()) * scale));

        int count = item.values().size();
        double step = count > 1 ? (WIDTH - 4.0 * PAD) / (count - 1) : 0;
        StringBuilder points = new StringBuilder();
        StringBuilder marks = new StringBuilder();
        for (int i = 0; i < count; i++) {
            Double v = item.values().get(i);
            if (v == null) {
                continue;
            }
            double x = 2 * PAD + i * step;
            double y = y(v, bottom, scale);
            points.append(f("%.1f,%.1f ", x, y));
            String color = v < item.low() || v > item.high() ? "#c0392b" : "#1f5f8b";
            marks.append(f("<circle cx=\"%.1f\" cy=\"%.1f\" r=\"3.5\" fill=\"%s\"/>", x, y, color));
            marks.append(f("<text x=\"%.1f\" y=\"%.1f\" font-size=\"10\" text-anchor=\"middle\" fill=\"#333333\">%.1f</text>",
                    x, y - 7, v));
        }
        svg.append("<polyline fill=\"none\" stroke=\"#1f5f8b\" stroke-width=\"1.8\" points=\"").append(points.toString().trim()).append("\"/>");
        return svg.append(marks).append("</svg>").toString();
    }

    private static double y(double value, double bottom, double scale) {
        return HEIGHT - PAD - (value - bottom) * scale;
    }

    private static String f(String format, Object... args) {
        return String.format(Locale.ROOT, format, args);
    }
}
