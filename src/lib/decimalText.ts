// en-US grouping that can't be a decimal comma: two or more groups, or groups then a point ("1,234,567", "1,234.5")
const GROUPED = /^[1-9]\d{0,2}(?:(?:,\d{3}){2,}(?:\.\d*)?|(?:,\d{3})+\.\d*)$/;

// typed number -> text with one point. a comma counts as the point and the first separator wins ("0,5" 0.5,
// "1,000" 1.000, "1.000,5" 1.0005), so a misread only ever makes it smaller. GROUPED text is thousands
export function decimalText(v: string): string {
  const g = v.replace(/[^0-9.,]/g, "");
  if (GROUPED.test(g)) return g.replace(/,/g, "");
  const t = g.replace(/,/g, ".");
  const i = t.indexOf(".");
  return i < 0 ? t : t.slice(0, i + 1) + t.slice(i + 1).replace(/\./g, "");
}
